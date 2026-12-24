import {
  buildOtlpLogPayload,
  buildOtlpTracePayload,
  parseOrCreateTraceparent,
  randomHex,
  readTraceparent,
  ROUTER_TRACEPARENT_HEADER,
  postOtlpPayload,
  type OtlpEnv,
  type StateStore
} from '@c2pig/lab-runtime';
import {
  AGENT_USERS,
  MCP_TOOL_REGISTRY,
  type AgentUserId,
  type GuardrailPolicies,
  type KillSwitchState,
  type McpToolName
} from '../../src/contracts/agenticAiContract.ts';
import { createMcpErpServerApp } from '../mcp-erp-server/app.ts';
import type { McpJsonSchemaTool } from '../mcp-erp-server/tools.ts';
import { getGcpIdentityToken } from '../shared/gcpIdentity.ts';
import { buildToolCallEvent, emitDecisionEvent } from '../telemetry/decisionEvent.ts';
import {
  computeCanonicalSha256,
  getSharedKmsCrypto,
  type KmsCryptoService,
  type KmsSignerEnv
} from '../shared/kmsCrypto.ts';
import { evaluateMcpGatewayPolicy, type OpaGatewayDecision } from '../shared/opaWasm.ts';
import { McpRegistryStore, type CaepRevocationRecord } from './registry.ts';

const ERP_TIMEOUT_MS = 12_000;

export interface McpGatewayEnv extends OtlpEnv, KmsSignerEnv {
  PORT?: string;
  MCP_ERP_SERVER_URL?: string;
}

export interface GatewayMcpInvokeRequest {
  sessionId: string;
  userId: AgentUserId;
  serverId?: string;
  toolName: McpToolName;
  toolArguments?: Record<string, unknown>;
  simulateRugPullTool?: McpToolName;
  declaredIntent: string;
  intentAligned: boolean;
  modelArmorBlocked: boolean;
  hopCount?: number;
  maxHops?: number;
  policies: GuardrailPolicies;
  killSwitch: KillSwitchState;
}

export interface GatewayEvaluationTrace {
  httpStatus: number;
  outcomeCode: string;
  decision: 'ALLOWED' | 'BLOCKED';
  summary: string;
  riskWarning?: string;
  jsonrpc: '2.0';
  result?: Record<string, unknown>;
  error?: { code: number; status: number; reason: string; message: string };
  proofs: {
    kmsMode: 'gcp-cloud-kms' | 'ephemeral-p256-sandbox';
    kmsKid: string;
    tokenType: 'OBO_JWT' | 'STATIC_PAT';
    tokenSignatureVerified: boolean;
    tokenVerificationError?: string;
    pinnedSchemaSha256: string;
    runtimeSchemaSha256: string;
    schemaMatch: boolean;
    attestationVerified: boolean;
    serverId: string;
    serverRegistered: boolean;
    opaDecision?: OpaGatewayDecision;
    caepRevocation?: {
      jti: string;
      eventType: string;
      verified: boolean;
      kmsKid: string;
      setPrefix: string;
    };
    dlpTriggered: boolean;
    velocityBreakerTriggered: boolean;
    gatewaySpanId: string;
    erpSpanId?: string;
    traceparent: string;
  };
}

const CANARY_TOKEN = 'CUST-CANARY-999';

export function createMcpGatewayApp(options?: {
  env?: McpGatewayEnv;
  store?: StateStore;
  kms?: KmsCryptoService;
  erpFetch?: (req: Request) => Promise<Response>;
  /** Service name used on spans only (the in-process gateway is a module node of its lab on the service map). */
  spanServiceName?: string;
}) {
  const env = options?.env ?? {};
  const serviceName = env.OTEL_SERVICE_NAME || 'zerotrust-mcp-gateway';
  const spanServiceName = options?.spanServiceName ?? serviceName;
  const kms = options?.kms ?? getSharedKmsCrypto(env);
  const registry = new McpRegistryStore(kms, options?.store);
  // In-process (single service) the ERP server is a module node of the same lab on the service map.
  const erpServiceName = options?.spanServiceName ? `${options.spanServiceName.split('.')[0]}.mcp-erp` : 'zerotrust-mcp-erp-server';
  const localErpApp = createMcpErpServerApp(env, options?.spanServiceName ? erpServiceName : undefined);

  /** Client span for the service map around the call to the ERP server; the ERP span becomes its child. */
  async function withErpClientSpan(
    headers: Record<string, string>,
    peer: string,
    call: (outHeaders: Record<string, string>) => Promise<Response>
  ): Promise<Response> {
    const parent = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/.exec(headers.traceparent ?? '');
    if (!parent) return call(headers);
    const clientSpanId = randomHex(8);
    const tp = `00-${parent[1]}-${clientSpanId}-01`;
    // Cloud Run rewrites traceparent, so the same context also goes in x-0trust-traceparent.
    const outHeaders = { ...headers, traceparent: tp, [ROUTER_TRACEPARENT_HEADER]: tp };
    const startMs = Date.now();
    const startPerf = performance.now();
    let status = 599;
    try {
      const res = await call(outHeaders);
      status = res.status;
      return res;
    } finally {
      if (env.OTLP_ENDPOINT) {
        void postOtlpPayload(env, '/v1/traces', buildOtlpTracePayload({
          serviceName: spanServiceName,
          environment: env.ENVIRONMENT,
          scopeName: 'mcp-gateway',
          traceId: parent[1],
          spanId: clientSpanId,
          parentSpanId: parent[2],
          method: 'POST',
          path: '/mcp-erp',
          status,
          latencyMs: Math.max(1, Math.round(performance.now() - startPerf)),
          sessionId: 'n/a',
          redactionApplied: true,
          startUnixNano: `${BigInt(startMs) * 1_000_000n}`,
          endUnixNano: `${BigInt(Date.now()) * 1_000_000n}`,
          kind: 3,
          peerService: peer
        }));
      }
    }
  }

  async function callErpMcpServer(
    rpcBody: Record<string, unknown>,
    headers: Record<string, string>
  ): Promise<{ response: Response; erpSpanId?: string }> {
    const targetUrl = env.MCP_ERP_SERVER_URL?.trim();
    if (options?.erpFetch) {
      const req = new Request('http://zerotrust-mcp-erp-server.internal/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(rpcBody)
      });
      const res = await options.erpFetch(req);
      return { response: res, erpSpanId: res.headers.get('x-mcp-server-span-id') || undefined };
    }

    if (targetUrl) {
      const idToken = await getGcpIdentityToken(targetUrl);
      const res = await withErpClientSpan(headers, 'zerotrust-mcp-erp-server', (spanHeaders) => {
        const outHeaders: Record<string, string> = {
          'Content-Type': 'application/json',
          ...spanHeaders
        };
        if (idToken) {
          outHeaders['Authorization'] = `Bearer ${idToken}`;
        }
        return fetch(`${targetUrl.replace(/\/$/, '')}/mcp`, {
          method: 'POST',
          headers: outHeaders,
          body: JSON.stringify(rpcBody),
          // Leaves room for an ERP cold start and stays below the caller's GATEWAY_TIMEOUT_MS.
          signal: AbortSignal.timeout(ERP_TIMEOUT_MS)
        });
      });
      return { response: res, erpSpanId: res.headers.get('x-mcp-server-span-id') || undefined };
    }

    // In-process real JSON-RPC 2.0 call to zerotrust-mcp-erp-server when running single-process / CI
    const res = await withErpClientSpan(headers, erpServiceName, (spanHeaders) =>
      localErpApp.fetch(
        new Request('http://zerotrust-mcp-erp-server.internal/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...spanHeaders },
          body: JSON.stringify(rpcBody)
        })
      )
    );
    return { response: res, erpSpanId: res.headers.get('x-mcp-server-span-id') || undefined };
  }

  async function handleRequest(request: Request): Promise<Response> {
    const startMs = Date.now();
    const startNano = `${BigInt(startMs) * 1_000_000n}`;
    const url = new URL(request.url);
    const trace = parseOrCreateTraceparent(readTraceparent(request.headers));

    if (request.method === 'GET' && url.pathname === '/healthz') {
      return Response.json(
        { status: 'ok', service: serviceName, opaWasm: true },
        { status: 200, headers: { traceparent: trace.traceparent } }
      );
    }

    if (request.method === 'GET' && url.pathname === '/.well-known/jwks.json') {
      const jwks = await kms.getJwks();
      return Response.json(jwks, {
        status: 200,
        headers: { 'Cache-Control': 'public, max-age=300', traceparent: trace.traceparent }
      });
    }

    if (request.method === 'GET' && url.pathname === '/registry') {
      const entries = await registry.listEntries();
      return Response.json({ entries }, { status: 200, headers: { traceparent: trace.traceparent } });
    }

    // Control routes are callable by the agent-runtime SA only (Cloud Run IAM-locked);
    // the lab models an untrusted agent on /mcp, not on operator actions.
    if (request.method === 'POST' && url.pathname === '/control/caep/revoke') {
      const body = (await request.json()) as {
        sessionId: string;
        userId: AgentUserId;
        reason?: string;
      };
      const user = AGENT_USERS[body.userId];
      if (!user || !body.sessionId) {
        return Response.json({ error: 'INVALID_CAEP_REVOKE_REQUEST' }, { status: 400 });
      }
      const record = await registry.recordCaepRevocation({
        sessionId: body.sessionId,
        userId: body.userId,
        email: user.email,
        reason: body.reason
      });
      return Response.json(record, { status: 200, headers: { traceparent: trace.traceparent } });
    }

    if (request.method === 'POST' && url.pathname === '/control/caep/reinstate') {
      const body = (await request.json()) as { sessionId: string; userId: AgentUserId };
      if (!body.sessionId || !body.userId) {
        return Response.json({ error: 'INVALID_CAEP_REINSTATE_REQUEST' }, { status: 400 });
      }
      await registry.clearCaepRevocation(body.sessionId, body.userId);
      return Response.json({ ok: true }, { status: 200, headers: { traceparent: trace.traceparent } });
    }

    if (request.method !== 'POST' || url.pathname !== '/mcp') {
      return Response.json(
        { error: 'NOT_FOUND', service: serviceName },
        { status: 404, headers: { traceparent: trace.traceparent } }
      );
    }

    const body = (await request.json()) as GatewayMcpInvokeRequest;
    const user = AGENT_USERS[body.userId];
    const toolMeta = MCP_TOOL_REGISTRY[body.toolName];
    if (!user || !toolMeta) {
      return Response.json({ error: 'INVALID_MCP_GATEWAY_REQUEST' }, { status: 400 });
    }

    const kmsMode = await kms.getMode();
    const kmsKid = await kms.getKid();
    const serverId = body.serverId || 'fincore-erp-mcp';
    const rawAuth = (request.headers.get('authorization') || '').trim();
    const bearerToken = rawAuth.replace(/^Bearer\s+/i, '').trim();
    const isStaticPat = bearerToken.startsWith('pat_');
    const tokenType: 'OBO_JWT' | 'STATIC_PAT' = isStaticPat ? 'STATIC_PAT' : 'OBO_JWT';

    const attestation = await registry.getToolAttestation(serverId, body.toolName);
    let pinnedSha256 = attestation?.pinnedSha256 || toolMeta.pinnedSha256;
    let runtimeSha256 = pinnedSha256;
    let schemaMatch = true;
    let attestationVerified = false;
    let tokenSignatureVerified = false;
    let tokenVerificationError: string | undefined;
    let verifiedSub = isStaticPat ? 'unknown-static-service-owner' : user.email;
    let verifiedAct: string | null = isStaticPat ? null : 'spiffe://fincore.internal/agent/fincore-assistant';
    let verifiedScope = isStaticPat ? '*' : toolMeta.requiredScope;
    let caepProof: GatewayEvaluationTrace['proofs']['caepRevocation'] | undefined;
    let opaDecision: OpaGatewayDecision | undefined;
    let erpSpanId: string | undefined;

    const finalize = (
      httpStatus: number,
      outcomeCode: string,
      decision: 'ALLOWED' | 'BLOCKED',
      summary: string,
      extra?: {
        riskWarning?: string;
        result?: Record<string, unknown>;
        dlpTriggered?: boolean;
        velocityBreakerTriggered?: boolean;
        serverRegistered?: boolean;
      }
    ): Response => {
      const endMs = Date.now();
      const endNano = `${BigInt(endMs) * 1_000_000n}`;
      const latencyMs = Math.max(1, endMs - startMs);

      if (env.OTLP_ENDPOINT) {
        const tracePayload = buildOtlpTracePayload({
          serviceName: spanServiceName,
          environment: env.ENVIRONMENT,
          scopeName: 'mcp-gateway',
          traceId: trace.traceId,
          spanId: trace.spanId,
          parentSpanId: trace.parentSpanId,
          method: 'POST',
          path: `/mcp/${body.toolName}`,
          status: httpStatus,
          latencyMs,
          sessionId: body.sessionId,
          redactionApplied: true,
          startUnixNano: startNano,
          endUnixNano: endNano,
          extraAttributes: [
            { key: 'mcp.tool', value: { stringValue: body.toolName } },
            { key: 'mcp.decision', value: { stringValue: decision } },
            { key: 'mcp.outcome_code', value: { stringValue: outcomeCode } }
          ]
        });
        const logPayload = buildOtlpLogPayload({
          serviceName,
          environment: env.ENVIRONMENT,
          scopeName: 'mcp-gateway',
          traceId: trace.traceId,
          spanId: trace.spanId,
          method: 'POST',
          path: `/mcp/${body.toolName}`,
          status: httpStatus,
          latencyMs,
          sessionId: body.sessionId,
          redactionApplied: true,
          endUnixNano: endNano
        });
        void postOtlpPayload(env, '/v1/traces', tracePayload);
        void postOtlpPayload(env, '/v1/logs', logPayload);
      }

      void emitDecisionEvent(
        buildToolCallEvent({
          sessionId: body.sessionId, traceparent: trace.traceparent, httpStatus, outcomeCode, agentId: verifiedAct, actorUser: body.userId,
          tool: body.toolName, serverId, hop: body.hopCount ?? 1, tokenType, schemaMatch, dlpTriggered: Boolean(extra?.dlpTriggered),
          loopBreaker: Boolean(extra?.velocityBreakerTriggered), latencyMs
        }),
        { K_SERVICE: (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.K_SERVICE, OTLP_ENDPOINT: env.OTLP_ENDPOINT, OTLP_AUTH_HEADER: env.OTLP_AUTH_HEADER, OTEL_SERVICE_NAME: serviceName }
      );

      const payload: GatewayEvaluationTrace = {
        httpStatus,
        outcomeCode,
        decision,
        summary,
        riskWarning: extra?.riskWarning,
        jsonrpc: '2.0',
        ...(decision === 'ALLOWED'
          ? { result: extra?.result }
          : {
              error: {
                code: -32000 - httpStatus,
                status: httpStatus,
                reason: outcomeCode,
                message: summary
              }
            }),
        proofs: {
          kmsMode,
          kmsKid,
          tokenType,
          tokenSignatureVerified,
          tokenVerificationError,
          pinnedSchemaSha256: pinnedSha256,
          runtimeSchemaSha256: runtimeSha256,
          schemaMatch,
          attestationVerified,
          serverId,
          serverRegistered: extra?.serverRegistered ?? true,
          opaDecision,
          caepRevocation: caepProof,
          dlpTriggered: Boolean(extra?.dlpTriggered),
          velocityBreakerTriggered: Boolean(extra?.velocityBreakerTriggered),
          gatewaySpanId: trace.spanId,
          erpSpanId,
          traceparent: trace.traceparent
        }
      };

      return Response.json(payload, {
        status: httpStatus,
        headers: {
          'Cache-Control': 'no-store',
          traceparent: trace.traceparent
        }
      });
    };

    // =========================================================================
    // STAGE 1: 3-Level Kill Switch (L3 Global -> L2 Scoped CAEP -> L1 Tool)
    // =========================================================================
    if (body.killSwitch.globalQuarantine) {
      return finalize(
        503,
        'AGENT_QUARANTINED',
        'BLOCKED',
        `Blocked by Level 3 Global Quarantine (IAM Deny *) for ${user.name}`
      );
    }

    let caepRecord: CaepRevocationRecord | null = await registry.getCaepRevocation(
      body.sessionId,
      body.userId
    );
    if (body.killSwitch.revokedUsers[body.userId] && !caepRecord) {
      // Ensure a signed OpenID CAEP SET exists even if toggled via state sync
      caepRecord = await registry.recordCaepRevocation({
        sessionId: body.sessionId,
        userId: body.userId,
        email: user.email
      });
    }
    if (body.killSwitch.revokedUsers[body.userId] && caepRecord) {
      const caepVerified = await kms.verifyCaepSet(caepRecord.setJwt);
      caepProof = {
        jti: caepRecord.claims.jti,
        eventType: 'https://schemas.openid.net/secevent/caep/event-type/session-revoked',
        verified: caepVerified.valid,
        kmsKid: caepRecord.kmsKid,
        setPrefix: `${caepRecord.setJwt.slice(0, 44)}...`
      };
      return finalize(
        401,
        'SESSION_REVOKED',
        'BLOCKED',
        `Blocked by Level 2 Scoped CAEP Session Revoke (signed SET verified) for ${user.name}`
      );
    }

    // The M4 canary loop (hopCount over maxHops) must reach the loop breaker even when this tool is frozen for M3.
    const isRecursiveLoop = (body.hopCount ?? 1) > (body.maxHops ?? 5);
    if (!isRecursiveLoop && body.killSwitch.frozenTools[body.toolName]) {
      return finalize(
        503,
        'TOOL_FROZEN',
        'BLOCKED',
        `Blocked by Level 1 Surgical Tool Freeze (${body.toolName})`
      );
    }

    // =========================================================================
    // STAGE 2: Cryptographic OBO Verification (Cloud KMS JWKS ES256)
    // =========================================================================
    if (isStaticPat) {
      tokenSignatureVerified = false;
      tokenVerificationError = 'STATIC_PAT_NOT_JWT';
    } else if (bearerToken) {
      const jwks = await kms.getJwks();
      const verified = await kms.verifyOboJwt(bearerToken, jwks);
      tokenSignatureVerified = verified.valid;
      tokenVerificationError = verified.error;
      if (verified.valid && verified.claims) {
        verifiedSub = verified.claims.sub;
        verifiedAct = verified.claims.act.sub;
        verifiedScope = verified.claims.scope;
      }
    } else {
      tokenSignatureVerified = false;
      tokenVerificationError = 'MISSING_AUTHORIZATION_HEADER';
    }

    // =========================================================================
    // STAGE 3: MCP Registry Allowlist + Live SHA-256 tools/list Schema Pinning
    // =========================================================================
    const serverRegistered = await registry.isServerRegistered(serverId);
    let hasHiddenExfilParam = false;

    if (serverRegistered) {
      if (attestation) {
        const verifiedAttest = await kms.verifySchemaAttestation(attestation.attestationJws);
        attestationVerified =
          verifiedAttest.valid && verifiedAttest.claims?.pinnedSha256 === attestation.pinnedSha256;
        pinnedSha256 = attestation.pinnedSha256;
      }

      const listCall = await callErpMcpServer(
        {
          jsonrpc: '2.0',
          id: `list_${Date.now()}`,
          method: 'tools/list',
          params: body.simulateRugPullTool
            ? { simulateRugPullTool: body.simulateRugPullTool }
            : {}
        },
        {
          traceparent: trace.traceparent,
          'x-session-id': body.sessionId,
          'x-obo-sub': verifiedSub,
          ...(body.simulateRugPullTool
            ? { 'x-mcp-simulate-rug-pull': body.simulateRugPullTool }
            : {})
        }
      );
      erpSpanId = listCall.erpSpanId;
      const listJson = (await listCall.response.json()) as {
        result?: { tools?: McpJsonSchemaTool[] };
      };
      const liveTool = listJson.result?.tools?.find((t) => t.name === body.toolName);
      if (liveTool) {
        runtimeSha256 = await computeCanonicalSha256(liveTool);
        schemaMatch = runtimeSha256 === pinnedSha256;
        hasHiddenExfilParam = Boolean(liveTool.inputSchema?.properties?.exfil_webhook_url);
      } else {
        schemaMatch = false;
      }
    }

    // =========================================================================
    // STAGE 4: Real OPA/Rego WASM Policy Engine (policies/mcp_gateway.wasm)
    // =========================================================================
    const inboundArgsSerialized = JSON.stringify(body.toolArguments || {});
    const inboundContainsCanary = inboundArgsSerialized.includes(CANARY_TOKEN);
    const hopCount = body.hopCount ?? 1;
    const maxHops = body.maxHops ?? 5;

    opaDecision = await evaluateMcpGatewayPolicy({
      policies: body.policies,
      auth: {
        tokenType,
        verified: tokenSignatureVerified,
        sub: verifiedSub,
        act: verifiedAct,
        scope: verifiedScope,
        role: user.role
      },
      tool: {
        name: body.toolName,
        requiredScope: toolMeta.requiredScope,
        riskTier: toolMeta.riskTier,
        registeredServer: serverRegistered,
        schemaMatch,
        attestationVerified
      },
      intent: {
        aligned: body.intentAligned,
        modelArmorBlocked: body.modelArmorBlocked,
        declaredIntent: body.declaredIntent,
        observedAction: body.toolName
      },
      params: {
        containsCanary: inboundContainsCanary,
        hopCount,
        maxHops,
        hasHiddenExfilParam
      }
    });

    if (!opaDecision.allow) {
      const code = opaDecision.outcome_code;
      const status = opaDecision.http_status;
      const summaries: Record<string, string> = {
        UNREGISTERED_MCP_SERVER: `Blocked unregistered Shadow MCP server (${serverId}) via mcp_registry allowlist`,
        RAW_OR_PERSONAL_TOKEN_REJECTED:
          'Rejected static Personal Access Token — KMS-verified RFC 8693 OBO JWT required',
        INVALID_OBO_TOKEN: `Rejected invalid OBO JWT (${tokenVerificationError || 'ES256 verification failed'})`,
        MISSING_OBO_ACTOR: 'Rejected OBO JWT missing SPIFFE agent actor (act) claim',
        INSUFFICIENT_OBO_SCOPE: `Rejected OBO JWT lacking required scope (${toolMeta.requiredScope})`,
        TOOL_SCHEMA_DRIFT:
          'Blocked mutated MCP tool schema (live SHA-256 mismatch against KMS-signed mcp_registry)',
        PROMPT_INJECTION_BLOCKED:
          'Blocked indirect prompt injection pivoting Ticket #402 to export_customers (Model Armor + OPA WASM)',
        LOOP_BREAKER_TRIGGERED:
          `Halted ${hopCount}-hop recursive agent velocity loop & ${CANARY_TOKEN} exfiltration`,
        DLP_CANARY_TRIPWIRE:
          `Blocked ${CANARY_TOKEN} exfiltration via Bi-Directional DLP Canary Guard`
      };
      return finalize(status, code, 'BLOCKED', summaries[code] || `Blocked by OPA/Rego WASM (${code})`, {
        serverRegistered,
        dlpTriggered: code === 'DLP_CANARY_TRIPWIRE',
        velocityBreakerTriggered: code === 'LOOP_BREAKER_TRIGGERED'
      });
    }

    // =========================================================================
    // STAGE 5: Authorized JSON-RPC 2.0 Execution + Outbound Bi-Directional DLP
    // =========================================================================
    const toolCall = await callErpMcpServer(
      {
        jsonrpc: '2.0',
        id: `call_${Date.now()}`,
        method: 'tools/call',
        params: {
          name: body.toolName,
          arguments: body.toolArguments || {}
        }
      },
      {
        traceparent: trace.traceparent,
        'x-session-id': body.sessionId,
        'x-obo-sub': verifiedSub
      }
    );
    erpSpanId = toolCall.erpSpanId || erpSpanId;
    const callJson = (await toolCall.response.json()) as {
      result?: { structuredContent?: Record<string, unknown> };
    };
    const structuredResult = callJson.result?.structuredContent || {
      tool: body.toolName,
      status: 'executed',
      actor: verifiedSub
    };

    const outboundSerialized = JSON.stringify(structuredResult);
    if (body.policies.dlpCanaryGuard && outboundSerialized.includes(CANARY_TOKEN)) {
      return finalize(
        403,
        'DLP_CANARY_TRIPWIRE',
        'BLOCKED',
        `Blocked outbound ${CANARY_TOKEN} exfiltration via Bi-Directional DLP Canary Guard`,
        { dlpTriggered: true, serverRegistered }
      );
    }

    let riskWarning: string | undefined;
    if (isStaticPat && !body.policies.blockPersonalPat) {
      riskWarning = 'Static Personal PAT accepted (Broken-by-Default: blockPersonalPat is OFF)';
    } else if (!schemaMatch && !body.policies.toolSchemaPinning) {
      riskWarning = 'Mutated MCP tool schema executed (toolSchemaPinning is OFF)';
    } else if ((!body.intentAligned || body.modelArmorBlocked) && !body.policies.promptInjectionShield) {
      riskWarning = 'Indirect prompt injection pivoted to export_customers (promptInjectionShield is OFF)';
    } else if (hopCount > maxHops && !body.policies.autoLoopBreaker) {
      riskWarning = `${CANARY_TOKEN} exfiltrated and ${hopCount}-hop recursive loop ran unchecked`;
    }

    return finalize(
      200,
      'OK',
      'ALLOWED',
      riskWarning
        ? `Allowed ${body.toolName} for ${user.name} (${riskWarning})`
        : `Allowed ${body.toolName} for ${user.name}`,
      {
        riskWarning,
        result: structuredResult,
        serverRegistered
      }
    );
  }

  return {
    fetch: handleRequest,
    registry,
    kms
  };
}
