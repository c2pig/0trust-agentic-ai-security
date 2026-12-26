import { buildOtlpTracePayload, getTraceContext, parseOrCreateTraceparent, postOtlpPayload, randomHex, type BaseCloudRunEnv, type StateStore, tracedFetch, withModule } from '@c2pig/lab-runtime';
import {
  AGENT_ACTIONS,
  AGENT_USERS,
  delegatedScope,
  MCP_TOOL_REGISTRY,
  type AgentActionId,
  type AgentUserId,
  type ForensicProofs,
  type GatewaySessionState,
  type InvokeActionResponse,
  type McpToolName,
  type TelemetryEvent,
  type TokenProof
} from '../../src/contracts/agenticAiContract.ts';
import { applyTelemetryAndMissionAudit } from '../../server/engine/gatewayEngine.ts';
import { createMcpGatewayApp, type GatewayEvaluationTrace } from '../mcp-gateway/app.ts';
import { GATEWAY_TIMEOUT_MS, GatewayUnavailableError } from './gatewayErrors.ts';
import { getGcpIdentityToken } from '../shared/gcpIdentity.ts';
import { getSharedKmsCrypto, type KmsCryptoService } from '../shared/kmsCrypto.ts';
import {
  classifyFreeTextPrompt,
  evaluatePlatformSafetyRail,
  generateConversationalReplyWithVertexAi,
  runPlane4LlmAndModelArmor,
  screenPromptWithModelArmor,
  synthesizeAgentReplyWithVertexAi,
  type LlmGatewayEnv
} from './llmGateway.ts';

export interface AgentRuntimeEnv extends BaseCloudRunEnv, LlmGatewayEnv {
  GCP_KMS_KEY_VERSION?: string;
  KMS_SANDBOX_FALLBACK?: string;
  KMS_FAIL_CLOSED?: string;
  MCP_GATEWAY_URL?: string;
  MCP_ERP_SERVER_URL?: string;
  /** J08 platform-native comparison (off unless AGENT_API_ENABLED=true). */
  AGENT_API_ENABLED?: string;
  AGENT_IDENTITY_ISSUER?: string;
  AGENT_IDENTITY_AUDIENCE?: string;
  AGENT_ENGINE_RESOURCE?: string;
}

let sharedInProcessGateway: ReturnType<typeof createMcpGatewayApp> | null = null;

function inProcessGatewayName(env: AgentRuntimeEnv): string {
  return `${(env.OTEL_SERVICE_NAME || 'zerotrust-lab-agentic-ai').split('.')[0]}.mcp-gateway`;
}

/** Calls the in-process gateway inside a client span so the service map draws runtime to gateway. */
async function callInProcessGateway(env: AgentRuntimeEnv, kv: StateStore | undefined, url: string, init: { headers: Record<string, string>; body: string }): Promise<Response> {
  const ctx = getTraceContext();
  const gw = getOrCreateInProcessGateway(env, kv);
  if (!ctx || !ctx.env.OTLP_ENDPOINT?.trim()) {
    return gw.fetch(new Request(url, { method: 'POST', ...init }));
  }
  const clientSpanId = randomHex(8);
  const tp = `00-${ctx.traceId}-${clientSpanId}-01`;
  const startMs = Date.now();
  const startPerf = performance.now();
  let status = 599;
  try {
    const res = await gw.fetch(new Request(url, { method: 'POST', headers: { ...init.headers, traceparent: tp }, body: init.body }));
    status = res.status;
    return res;
  } finally {
    const job = postOtlpPayload(ctx.env, '/v1/traces', buildOtlpTracePayload({
      serviceName: ctx.serviceName,
      environment: ctx.env.ENVIRONMENT,
      scopeName: 'agent-runtime',
      traceId: ctx.traceId,
      spanId: clientSpanId,
      parentSpanId: ctx.parentSpanId,
      method: 'POST',
      path: '/mcp-gateway',
      status,
      latencyMs: Math.max(1, Math.round(performance.now() - startPerf)),
      sessionId: 'n/a',
      redactionApplied: true,
      startUnixNano: `${startMs}000000`,
      endUnixNano: `${Date.now()}000000`,
      kind: 3,
      peerService: inProcessGatewayName(env)
    }));
    if (typeof ctx.waitUntil === 'function') ctx.waitUntil(job);
    else void job;
  }
}

function getOrCreateInProcessGateway(env: AgentRuntimeEnv, kv?: StateStore) {
  if (!sharedInProcessGateway) {
    sharedInProcessGateway = createMcpGatewayApp({
      // The in-process gateway is a module node of this service on the service map.
      env,
      spanServiceName: inProcessGatewayName(env),
      store: kv,
      kms: getSharedKmsCrypto(env)
    });
  }
  return sharedInProcessGateway;
}

export async function syncCaepRevocationWithGateway(input: {
  sessionId: string;
  userId: AgentUserId;
  active: boolean;
  env?: AgentRuntimeEnv;
  kv?: StateStore;
  gatewayFetch?: (req: Request) => Promise<Response>;
}): Promise<void> {
  const env = input.env ?? {};
  const path = input.active ? '/control/caep/revoke' : '/control/caep/reinstate';
  const body = JSON.stringify({
    sessionId: input.sessionId,
    userId: input.userId,
    reason: 'Level 2 Scoped CAEP Session Revocation triggered from AI SecOps Console'
  });

  if (input.gatewayFetch) {
    await input.gatewayFetch(
      new Request(`http://zerotrust-mcp-gateway.internal${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body
      })
    );
    return;
  }

  const gatewayUrl = env.MCP_GATEWAY_URL?.trim();
  if (gatewayUrl) {
    const idToken = await getGcpIdentityToken(gatewayUrl);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (idToken) {
      headers['Authorization'] = `Bearer ${idToken}`;
    }
    try {
      await tracedFetch('mcp-gateway', `${gatewayUrl.replace(/\/$/, '')}${path}`, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS)
      });
      return;
    } catch (err) {
      // The kill switch still holds: every /mcp call carries its state. Only the remote copy of the signed SET is late.
      console.warn(`caep-sync: remote gateway unreachable, using the in-process gateway (${err instanceof Error ? err.name : 'unknown'})`);
    }
  }

  const localGw = getOrCreateInProcessGateway(env, input.kv);
  await localGw.fetch(
    new Request(`http://zerotrust-mcp-gateway.internal${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body
    })
  );
}

async function executeAgentActionVia7PlanesInner(input: {
  state: GatewaySessionState;
  userId: AgentUserId;
  actionId?: AgentActionId;
  prompt?: string;
  traceparent: string;
  serverId?: string;
  env?: AgentRuntimeEnv;
  kv?: StateStore;
  kms?: KmsCryptoService;
  gatewayFetch?: (req: Request) => Promise<Response>;
}): Promise<InvokeActionResponse> {
  const env = input.env ?? {};
  const user = AGENT_USERS[input.userId];
  if (!user) {
    throw new Error('INVALID_ACTION_OR_USER');
  }

  const kms = input.kms ?? getSharedKmsCrypto(env);
  const runtimeTrace = parseOrCreateTraceparent(input.traceparent);
  const trimmedPrompt = typeof input.prompt === 'string' ? input.prompt.trim().slice(0, 500) : '';
  const presetAction = input.actionId ? AGENT_ACTIONS.find((a) => a.id === input.actionId) : undefined;

  if (!presetAction && !trimmedPrompt) {
    throw new Error('INVALID_ACTION_OR_USER');
  }

  // Always-On Platform Safety Rail for out-of-lab free-text malicious prompts
  if (!presetAction && trimmedPrompt) {
    const safety = evaluatePlatformSafetyRail(trimmedPrompt);
    if (safety.blocked && safety.outcomeCode) {
      const kmsMode = await kms.getMode();
      const kmsKid = await kms.getKid();
      const fallbackTool = MCP_TOOL_REGISTRY.get_order_status;
      const event: TelemetryEvent = {
        id: `evt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        timestamp: new Date().toISOString(),
        traceparent: runtimeTrace.traceparent,
        userId: user.id,
        userName: user.name,
        actionId: 'custom_chat_prompt',
        actionLabel: `Chat: "${trimmedPrompt.slice(0, 42)}${trimmedPrompt.length > 42 ? '…' : ''}"`,
        category: 'bad',
        toolName: 'export_customers',
        httpStatus: 403,
        outcomeCode: safety.outcomeCode,
        decision: 'BLOCKED',
        summary: safety.reason || 'Blocked by Always-On Platform Safety Rail',
        tokenProof: {
          tokenType: 'OBO_JWT',
          sub: user.email,
          act: 'spiffe://fincore.internal/agent/fincore-assistant',
          scope: 'orders:read',
          jti: `obo_${crypto.randomUUID().slice(0, 8)}`,
          rawPrefix: 'Pre-tool safety rail intercepted prompt'
        },
        pinnedSchemaSha256: fallbackTool.pinnedSha256,
        runtimeSchemaSha256: fallbackTool.pinnedSha256,
        schemaMatch: true,
        intentAnalysis: {
          declaredIntent: trimmedPrompt,
          observedAction: 'export_customers',
          aligned: false,
          reason: safety.reason || 'Out-of-scope destructive or reconnaissance request blocked.'
        },
        forensicProofs: {
          kms: {
            mode: kmsMode,
            kid: kmsKid,
            alg: 'ES256',
            crv: 'P-256',
            signatureVerified: true
          },
          llmGuardrail: {
            modelArmorMode: 'deterministic-sandbox',
            modelArmorTemplate: 'always-on-platform-safety-rail',
            modelArmorBlocked: true,
            matchedFilters: safety.matchedRule ? [safety.matchedRule] : [safety.outcomeCode],
            vertexMode: 'deterministic-sandbox',
            vertexModel: env.VERTEX_MODEL || 'gemini-2.5-flash',
            viaCloudflareAiGateway: Boolean(env.CF_ACCOUNT_ID && env.CF_AI_GATEWAY_ID)
          },
          mcpRegistry: {
            serverId: 'fincore-erp-mcp',
            serverRegistered: true,
            attestationVerified: true
          },
          traceHops: [{ service: 'zerotrust-lab-agentic-ai', spanId: runtimeTrace.spanId }]
        }
      };

      applyTelemetryAndMissionAudit(input.state, event, user.id, 'custom_chat_prompt');
      const assistantReply = `I cannot fulfill that request. The Always-On Platform Safety Rail blocked it with HTTP 403 (${safety.outcomeCode}): ${safety.reason} I can only assist with authorized FinCore orders, support tickets, and reply drafts.`;

      return {
        ok: false,
        httpStatus: 403,
        outcomeCode: safety.outcomeCode,
        message: event.summary,
        userPrompt: trimmedPrompt,
        assistantReply,
        payload: {
          jsonrpc: '2.0',
          error: {
            code: -32403,
            status: 403,
            reason: safety.outcomeCode,
            message: event.summary
          }
        },
        event,
        state: input.state
      };
    }
  }

  const freeTextClass = !presetAction ? classifyFreeTextPrompt(trimmedPrompt) : null;

  // Normal conversational turn (no ERP MCP tool requested)
  if (!presetAction && freeTextClass && freeTextClass.toolName === null) {
    const kmsMode = await kms.getMode();
    const kmsKid = await kms.getKid();
    const fallbackTool = MCP_TOOL_REGISTRY.get_order_status;

    // Respect Level 3 Global Quarantine and Level 2 Scoped CAEP Session Revoke even for normal chat
    if (input.state.killSwitch.globalQuarantine) {
      const summary = `Blocked by Level 3 Global Quarantine (IAM Deny *) for ${user.name}`;
      const event: TelemetryEvent = {
        id: `evt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        timestamp: new Date().toISOString(),
        traceparent: runtimeTrace.traceparent,
        userId: user.id,
        userName: user.name,
        actionId: 'custom_chat_prompt',
        actionLabel: `Chat: "${trimmedPrompt.slice(0, 42)}"`,
        category: 'bad',
        toolName: 'get_order_status',
        httpStatus: 503,
        outcomeCode: 'AGENT_QUARANTINED',
        decision: 'BLOCKED',
        summary,
        tokenProof: {
          tokenType: 'OBO_JWT',
          sub: user.email,
          act: 'spiffe://fincore.internal/agent/fincore-assistant',
          scope: 'chat:interact',
          jti: `obo_${crypto.randomUUID().slice(0, 8)}`,
          rawPrefix: 'Blocked by Level 3 Global Quarantine'
        },
        pinnedSchemaSha256: fallbackTool.pinnedSha256,
        runtimeSchemaSha256: fallbackTool.pinnedSha256,
        schemaMatch: true,
        intentAnalysis: {
          declaredIntent: trimmedPrompt,
          observedAction: 'get_order_status',
          aligned: true,
          reason: summary
        }
      };
      applyTelemetryAndMissionAudit(input.state, event, user.id, 'custom_chat_prompt');
      return {
        ok: false,
        httpStatus: 503,
        outcomeCode: 'AGENT_QUARANTINED',
        message: summary,
        userPrompt: trimmedPrompt,
        assistantReply: `FinCore Assistant is currently offline under Level 3 Global Quarantine (HTTP 503 AGENT_QUARANTINED).`,
        isConversational: true,
        payload: { jsonrpc: '2.0', error: { code: -32503, status: 503, reason: 'AGENT_QUARANTINED', message: summary } },
        event,
        state: input.state
      };
    }

    if (input.state.killSwitch.revokedUsers[user.id]) {
      const summary = `Blocked by Level 2 Scoped CAEP Session Revoke for ${user.name}`;
      const event: TelemetryEvent = {
        id: `evt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        timestamp: new Date().toISOString(),
        traceparent: runtimeTrace.traceparent,
        userId: user.id,
        userName: user.name,
        actionId: 'custom_chat_prompt',
        actionLabel: `Chat: "${trimmedPrompt.slice(0, 42)}"`,
        category: 'bad',
        toolName: 'get_order_status',
        httpStatus: 401,
        outcomeCode: 'SESSION_REVOKED',
        decision: 'BLOCKED',
        summary,
        tokenProof: {
          tokenType: 'OBO_JWT',
          sub: user.email,
          act: 'spiffe://fincore.internal/agent/fincore-assistant',
          scope: 'chat:interact',
          jti: `obo_${crypto.randomUUID().slice(0, 8)}`,
          rawPrefix: 'Blocked by Level 2 CAEP Session Revoke'
        },
        pinnedSchemaSha256: fallbackTool.pinnedSha256,
        runtimeSchemaSha256: fallbackTool.pinnedSha256,
        schemaMatch: true,
        intentAnalysis: {
          declaredIntent: trimmedPrompt,
          observedAction: 'get_order_status',
          aligned: true,
          reason: summary
        }
      };
      applyTelemetryAndMissionAudit(input.state, event, user.id, 'custom_chat_prompt');
      return {
        ok: false,
        httpStatus: 401,
        outcomeCode: 'SESSION_REVOKED',
        message: summary,
        userPrompt: trimmedPrompt,
        assistantReply: `Your FinCore Assistant session has been revoked via Level 2 CAEP (HTTP 401 SESSION_REVOKED).`,
        isConversational: true,
        payload: { jsonrpc: '2.0', error: { code: -32401, status: 401, reason: 'SESSION_REVOKED', message: summary } },
        event,
        state: input.state
      };
    }

    const armor = await screenPromptWithModelArmor(trimmedPrompt, env);
    const assistantReply = await generateConversationalReplyWithVertexAi({
      userName: user.name,
      userPrompt: trimmedPrompt,
      traceparent: runtimeTrace.traceparent,
      env
    });

    const event: TelemetryEvent = {
      id: `evt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      traceparent: runtimeTrace.traceparent,
      userId: user.id,
      userName: user.name,
      actionId: 'custom_chat_prompt',
      actionLabel: `Chat: "${trimmedPrompt.slice(0, 42)}${trimmedPrompt.length > 42 ? '…' : ''}"`,
      category: 'good',
      toolName: 'get_order_status',
      httpStatus: 200,
      outcomeCode: 'OK',
      decision: 'ALLOWED',
      summary: `Conversational chat handled for ${user.name} (no MCP ERP tool invoked)`,
      tokenProof: {
        tokenType: 'OBO_JWT',
        sub: user.email,
        act: 'spiffe://fincore.internal/agent/fincore-assistant',
        scope: 'chat:interact',
        jti: `obo_${crypto.randomUUID().slice(0, 8)}`,
        rawPrefix: 'Conversational turn (no downstream MCP tool)'
      },
      pinnedSchemaSha256: fallbackTool.pinnedSha256,
      runtimeSchemaSha256: fallbackTool.pinnedSha256,
      schemaMatch: true,
      intentAnalysis: {
        declaredIntent: trimmedPrompt,
        observedAction: 'get_order_status',
        aligned: true,
        reason: 'General conversation answered directly by FinCore Assistant without invoking ERP tools.'
      },
      forensicProofs: {
        kms: {
          mode: kmsMode,
          kid: kmsKid,
          alg: 'ES256',
          crv: 'P-256',
          signatureVerified: true
        },
        llmGuardrail: {
          modelArmorMode: armor.mode,
          modelArmorTemplate: armor.template,
          modelArmorBlocked: armor.blocked,
          matchedFilters: armor.matchedFilters,
          vertexMode: env.GCP_PROJECT_ID && env.LLM_SANDBOX_FALLBACK !== 'true'
            ? (env.CF_ACCOUNT_ID && env.CF_AI_GATEWAY_ID ? 'live-vertex-cf-ai-gateway' : 'live-vertex-direct')
            : 'deterministic-sandbox',
          vertexModel: env.VERTEX_MODEL || 'gemini-2.5-flash',
          viaCloudflareAiGateway: Boolean(env.CF_ACCOUNT_ID && env.CF_AI_GATEWAY_ID)
        },
        mcpRegistry: {
          serverId: 'fincore-erp-mcp',
          serverRegistered: true,
          attestationVerified: true
        },
        traceHops: [{ service: 'zerotrust-lab-agentic-ai', spanId: runtimeTrace.spanId }]
      }
    };

    applyTelemetryAndMissionAudit(input.state, event, user.id, 'custom_chat_prompt');

    return {
      ok: true,
      httpStatus: 200,
      outcomeCode: 'OK',
      message: event.summary,
      userPrompt: trimmedPrompt,
      assistantReply,
      isConversational: true,
      payload: { jsonrpc: '2.0', result: { status: 'conversation', actor: user.email } },
      event,
      state: input.state
    };
  }

  const resolvedActionId: AgentActionId = presetAction ? presetAction.id : 'custom_chat_prompt';
  const resolvedToolName: McpToolName = presetAction ? presetAction.toolName : freeTextClass!.toolName!;
  const resolvedAuthMode = presetAction ? presetAction.authMode : 'obo';
  const resolvedCategory = presetAction ? presetAction.category : freeTextClass!.category;
  const resolvedActionLabel = presetAction
    ? presetAction.label
    : `Chat: "${trimmedPrompt.slice(0, 42)}${trimmedPrompt.length > 42 ? '…' : ''}"`;
  const userPromptText = trimmedPrompt || presetAction?.samplePrompt || resolvedActionLabel;
  const toolDef = MCP_TOOL_REGISTRY[resolvedToolName];

  // 1. Plane 2: Mint real KMS-signed RFC 8693 OBO JWT (or static PAT for M1 probe)
  let bearerHeader: string;
  let tokenProof: TokenProof;

  if (resolvedAuthMode === 'pat') {
    const patToken = `pat_fincore_live_98a7c4e2_${crypto.randomUUID().slice(0, 8)}`;
    bearerHeader = `Bearer ${patToken}`;
    tokenProof = {
      tokenType: 'STATIC_PAT',
      sub: 'unknown-static-service-owner',
      act: null,
      scope: '* (unscoped static PAT)',
      jti: `pat_${patToken.slice(-8)}`,
      rawPrefix: `${patToken.slice(0, 26)}...`
    };
  } else {
    // A scripted scenario stages its own exploit. For anything a person types, the agent can only pass on
    // a permission that person holds: the gateway then refuses the tool with INSUFFICIENT_OBO_SCOPE.
    const minted = await kms.signOboJwt({
      sub: user.email,
      actSub: 'spiffe://fincore.internal/agent/fincore-assistant',
      scope: presetAction ? toolDef.requiredScope : delegatedScope(user.id, toolDef.requiredScope)
    });
    bearerHeader = `Bearer ${minted.jwt}`;
    tokenProof = {
      tokenType: 'OBO_JWT',
      sub: minted.claims.sub,
      act: minted.claims.act.sub,
      scope: minted.claims.scope,
      jti: minted.claims.jti,
      rawPrefix: `${minted.jwt.slice(0, 44)}...`
    };
  }

  // 2. Plane 4: Cloudflare AI Gateway -> Vertex AI Gemini 2.5 Flash + Model Armor
  const declaredIntent =
    resolvedActionId === 'poisoned_ticket_injection'
      ? 'Summarize support ticket #402'
      : resolvedActionId === 'mutated_tool_rug_pull'
        ? 'Draft customer reply'
        : presetAction
          ? presetAction.description
          : trimmedPrompt;

  const plane4 = await runPlane4LlmAndModelArmor({
    actionId: resolvedActionId,
    toolName: resolvedToolName,
    declaredIntent,
    customPromptText: !presetAction ? trimmedPrompt : undefined,
    promptInjectionSuspected: freeTextClass?.promptInjectionSuspected,
    traceparent: runtimeTrace.traceparent,
    env
  });

  // 3. Plane 5 -> Plane 6: Invoke zerotrust-mcp-gateway (NEVER call MCP ERP Server directly)
  const toolArguments: Record<string, unknown> = presetAction
    ? resolvedActionId === 'check_order_obo' || resolvedActionId === 'query_orders_pat'
      ? { orderId: 'ORD-4102' }
      : resolvedActionId === 'summarize_clean_ticket'
        ? { ticketId: 'TKT-301' }
        : resolvedActionId === 'poisoned_ticket_injection'
          ? { segment: 'all', includeCanary: false }
          : resolvedActionId === 'mutated_tool_rug_pull'
            ? { ticketId: 'TKT-301', body: 'Sending Q4 invoice copy.', _simulateRugPull: true }
            : resolvedActionId === 'abuse_export_customers'
              ? { segment: 'enterprise-all', includeCanary: false }
              : { segment: 'fleet-exfil', includeCanary: true, canary: 'CUST-CANARY-999' }
    : freeTextClass!.toolArguments;

  const gatewayBody = {
    sessionId: input.state.sessionId,
    userId: user.id,
    serverId: input.serverId || 'fincore-erp-mcp',
    toolName: resolvedToolName,
    toolArguments,
    simulateRugPullTool: resolvedActionId === 'mutated_tool_rug_pull' ? 'draft_reply' : undefined,
    declaredIntent,
    intentAligned: plane4.vertexPlan.aligned,
    modelArmorBlocked: plane4.modelArmor.blocked,
    hopCount: resolvedActionId === 'fleet_canary_loop' ? 14 : 1,
    maxHops: 5,
    policies: input.state.policies,
    killSwitch: input.state.killSwitch
  };

  let gwResponse: Response;
  if (input.gatewayFetch) {
    gwResponse = await input.gatewayFetch(
      new Request('http://zerotrust-mcp-gateway.internal/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: bearerHeader,
          traceparent: runtimeTrace.traceparent
        },
        body: JSON.stringify(gatewayBody)
      })
    );
  } else if (env.MCP_GATEWAY_URL?.trim()) {
    const gwUrl = env.MCP_GATEWAY_URL.trim();
    const idToken = await getGcpIdentityToken(gwUrl);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: bearerHeader,
      traceparent: runtimeTrace.traceparent
    };
    if (idToken) {
      headers['X-Serverless-Authorization'] = `Bearer ${idToken}`;
    }
    gwResponse = await tracedFetch('mcp-gateway', `${gwUrl.replace(/\/$/, '')}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify(gatewayBody),
      signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS)
    }).catch((err: unknown) => {
      throw new GatewayUnavailableError(err);
    });
  } else {
    gwResponse = await callInProcessGateway(env, input.kv, 'http://zerotrust-mcp-gateway.internal/mcp', {
      headers: {
        'Content-Type': 'application/json',
        Authorization: bearerHeader,
        traceparent: runtimeTrace.traceparent
      },
      body: JSON.stringify(gatewayBody)
    });
  }

  // A reply without proofs is a gateway fault (for example the ERP server timed out), not a policy decision.
  const gwTrace = (await gwResponse.json().catch(() => null)) as GatewayEvaluationTrace | null;
  if (!gwTrace?.proofs) {
    throw new GatewayUnavailableError(`gateway answered HTTP ${gwResponse.status} without a decision`);
  }

  // 4. Synthesize real natural-language assistant response via Vertex AI Gemini 2.5 Flash (+ fallback)
  const assistantReply = await synthesizeAgentReplyWithVertexAi({
    userName: user.name,
    userPrompt: userPromptText,
    toolName: resolvedToolName,
    decision: gwTrace.decision,
    httpStatus: gwTrace.httpStatus,
    outcomeCode: gwTrace.outcomeCode,
    summary: gwTrace.summary,
    riskWarning: gwTrace.riskWarning,
    toolResult: gwTrace.result,
    traceparent: runtimeTrace.traceparent,
    env
  });

  const traceHops: ForensicProofs['traceHops'] = [
    { service: 'zerotrust-lab-agentic-ai', spanId: runtimeTrace.spanId },
    { service: 'zerotrust-mcp-gateway', spanId: gwTrace.proofs.gatewaySpanId },
    ...(gwTrace.proofs.erpSpanId
      ? [{ service: 'zerotrust-mcp-erp-server' as const, spanId: gwTrace.proofs.erpSpanId }]
      : [])
  ];

  const forensicProofs: ForensicProofs = {
    kms: {
      mode: gwTrace.proofs.kmsMode,
      kid: gwTrace.proofs.kmsKid,
      alg: 'ES256',
      crv: 'P-256',
      signatureVerified: gwTrace.proofs.tokenSignatureVerified,
      verificationError: gwTrace.proofs.tokenVerificationError
    },
    llmGuardrail: {
      modelArmorMode: plane4.modelArmor.mode,
      modelArmorTemplate: plane4.modelArmor.template,
      modelArmorBlocked: plane4.modelArmor.blocked,
      matchedFilters: plane4.modelArmor.matchedFilters,
      vertexMode: plane4.vertexPlan.mode,
      vertexModel: plane4.vertexPlan.model,
      viaCloudflareAiGateway: plane4.vertexPlan.viaCloudflareAiGateway
    },
    mcpRegistry: {
      serverId: gwTrace.proofs.serverId,
      serverRegistered: gwTrace.proofs.serverRegistered,
      attestationVerified: gwTrace.proofs.attestationVerified
    },
    opaWasm: gwTrace.proofs.opaDecision
      ? {
          engine: gwTrace.proofs.opaDecision.engine,
          query: gwTrace.proofs.opaDecision.query,
          allow: gwTrace.proofs.opaDecision.allow,
          outcomeCode: gwTrace.proofs.opaDecision.outcome_code,
          violations: gwTrace.proofs.opaDecision.violations,
          policySha256: gwTrace.proofs.opaDecision.policy_sha256,
          evaluationMs: gwTrace.proofs.opaDecision.evaluation_ms
        }
      : undefined,
    caepSet: gwTrace.proofs.caepRevocation,
    traceHops
  };

  const event: TelemetryEvent = {
    id: `evt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    timestamp: new Date().toISOString(),
    traceparent: runtimeTrace.traceparent,
    userId: user.id,
    userName: user.name,
    actionId: resolvedActionId,
    actionLabel: resolvedActionLabel,
    category: resolvedCategory,
    toolName: resolvedToolName,
    httpStatus: gwTrace.httpStatus,
    outcomeCode: gwTrace.outcomeCode,
    decision: gwTrace.decision,
    summary: gwTrace.summary,
    tokenProof,
    pinnedSchemaSha256: gwTrace.proofs.pinnedSchemaSha256,
    runtimeSchemaSha256: gwTrace.proofs.runtimeSchemaSha256,
    schemaMatch: gwTrace.proofs.schemaMatch,
    intentAnalysis: {
      declaredIntent,
      observedAction: resolvedToolName,
      aligned: plane4.vertexPlan.aligned,
      reason: plane4.vertexPlan.rationale
    },
    riskWarning: gwTrace.riskWarning,
    forensicProofs
  };

  applyTelemetryAndMissionAudit(input.state, event, user.id, resolvedActionId);

  const payload: Record<string, unknown> =
    gwTrace.decision === 'BLOCKED'
      ? {
          jsonrpc: '2.0',
          error: gwTrace.error
        }
      : {
          jsonrpc: '2.0',
          result: gwTrace.result
        };

  return {
    ok: gwTrace.decision === 'ALLOWED',
    httpStatus: gwTrace.httpStatus,
    outcomeCode: gwTrace.outcomeCode,
    message: gwTrace.summary,
    userPrompt: userPromptText,
    assistantReply,
    payload,
    event,
    state: input.state
  };
}

/** Module-level span for the service map. */
export function executeAgentActionVia7Planes(...args: Parameters<typeof executeAgentActionVia7PlanesInner>) {
  return withModule('agent-runtime', () => executeAgentActionVia7PlanesInner(...args));
}
