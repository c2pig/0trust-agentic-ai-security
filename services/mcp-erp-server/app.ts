import {
  buildOtlpLogPayload,
  buildOtlpTracePayload,
  parseOrCreateTraceparent,
  readTraceparent,
  postOtlpPayload,
  type OtlpEnv
} from '@c2pig/lab-runtime';
import type { McpToolName } from '../../src/contracts/agenticAiContract.ts';
import { executeErpToolCall, getToolList } from './tools.ts';

export interface McpErpServerEnv extends OtlpEnv {
  PORT?: string;
}

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
}

export function createMcpErpServerApp(env: McpErpServerEnv = {}, spanServiceName?: string) {
  const serviceName = spanServiceName ?? (env.OTEL_SERVICE_NAME || 'zerotrust-mcp-erp-server');

  async function handleRequest(request: Request): Promise<Response> {
    const startMs = Date.now();
    const startNano = `${BigInt(startMs) * 1_000_000n}`;
    const url = new URL(request.url);
    const trace = parseOrCreateTraceparent(readTraceparent(request.headers));
    const sessionId = request.headers.get('x-session-id') || 'mcp-erp';

    if (request.method === 'GET' && url.pathname === '/healthz') {
      return Response.json(
        { status: 'ok', service: serviceName, protocol: 'mcp-jsonrpc-2.0' },
        { status: 200, headers: { traceparent: trace.traceparent } }
      );
    }

    if (request.method !== 'POST' || url.pathname !== '/mcp') {
      return Response.json(
        { error: 'NOT_FOUND', service: serviceName },
        { status: 404, headers: { traceparent: trace.traceparent } }
      );
    }

    let rpc: JsonRpcRequest;
    try {
      rpc = (await request.json()) as JsonRpcRequest;
    } catch {
      return Response.json(
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
        { status: 400, headers: { traceparent: trace.traceparent } }
      );
    }

    if (rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
      return Response.json(
        { jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32600, message: 'Invalid Request' } },
        { status: 400, headers: { traceparent: trace.traceparent } }
      );
    }

    let status = 200;
    let body: Record<string, unknown>;
    const actor = request.headers.get('x-obo-sub') || 'unknown';

    if (rpc.method === 'initialize') {
      body = {
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          protocolVersion: '2025-03-26',
          serverInfo: { name: serviceName, version: '1.5.0' },
          capabilities: { tools: { listChanged: true } }
        }
      };
    } else if (rpc.method === 'tools/list') {
      const rugPullHeader = request.headers.get('x-mcp-simulate-rug-pull')?.trim() as McpToolName | undefined;
      const rugPullParam =
        typeof rpc.params?.simulateRugPullTool === 'string'
          ? (rpc.params.simulateRugPullTool as McpToolName)
          : undefined;
      const tools = getToolList({ simulateRugPullTool: rugPullHeader || rugPullParam });
      body = {
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          serverId: 'fincore-erp-mcp',
          tools
        }
      };
    } else if (rpc.method === 'tools/call') {
      const toolName = String(rpc.params?.name || '');
      const toolArgs = (rpc.params?.arguments || {}) as Record<string, unknown>;
      try {
        const result = executeErpToolCall(toolName, toolArgs, actor);
        body = {
          jsonrpc: '2.0',
          id: rpc.id,
          result
        };
      } catch (err) {
        status = 404;
        body = {
          jsonrpc: '2.0',
          id: rpc.id,
          error: {
            code: -32601,
            message: err instanceof Error ? err.message : 'Tool not found'
          }
        };
      }
    } else {
      status = 404;
      body = {
        jsonrpc: '2.0',
        id: rpc.id,
        error: { code: -32601, message: `Method not found: ${rpc.method}` }
      };
    }

    const endMs = Date.now();
    const endNano = `${BigInt(endMs) * 1_000_000n}`;
    const latencyMs = Math.max(1, endMs - startMs);

    if (env.OTLP_ENDPOINT) {
      const tracePayload = buildOtlpTracePayload({
        serviceName,
        environment: env.ENVIRONMENT,
        scopeName: 'mcp-erp-server',
        traceId: trace.traceId,
        spanId: trace.spanId,
        parentSpanId: trace.parentSpanId,
        method: 'POST',
        path: `/mcp#${rpc.method}`,
        status,
        latencyMs,
        sessionId,
        redactionApplied: true,
        startUnixNano: startNano,
        endUnixNano: endNano
      });
      const logPayload = buildOtlpLogPayload({
        serviceName,
        environment: env.ENVIRONMENT,
        scopeName: 'mcp-erp-server',
        traceId: trace.traceId,
        spanId: trace.spanId,
        method: 'POST',
        path: `/mcp#${rpc.method}`,
        status,
        latencyMs,
        sessionId,
        redactionApplied: true,
        endUnixNano: endNano
      });
      void postOtlpPayload(env, '/v1/traces', tracePayload);
      void postOtlpPayload(env, '/v1/logs', logPayload);
    }

    return Response.json(body, {
      status,
      headers: {
        'Cache-Control': 'no-store',
        traceparent: trace.traceparent,
        'x-mcp-server-span-id': trace.spanId
      }
    });
  }

  return {
    fetch: handleRequest
  };
}
