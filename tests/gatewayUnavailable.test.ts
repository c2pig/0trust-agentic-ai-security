import assert from 'node:assert/strict';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import { MemoryKvAdapter } from '@c2pig/lab-runtime';
import { createCloudRunApp } from '../server/app.ts';

async function invokeAgainst(handler: RequestListener): Promise<Response> {
  const gateway = createServer(handler);
  await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    const app = createCloudRunApp({
      env: {
        ENVIRONMENT: 'development',
        LAB_SLUG: 'agentic-ai',
        KMS_SANDBOX_FALLBACK: 'true',
        MCP_GATEWAY_URL: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`
      },
      kv: new MemoryKvAdapter({ labSlug: 'agentic-ai' })
    });
    return await app.request('http://localhost:6185/api/agentic-ai/invoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Id': 'gw-down-01' },
      body: JSON.stringify({ session_id: 'gw-down-01', userId: 'devon.park', actionId: 'check_order_obo' })
    });
  } finally {
    gateway.close();
  }
}

describe('MCP gateway without a decision', () => {
  it('answers 503 with a retry hint when the gateway drops the connection', async () => {
    const res = await invokeAgainst((req) => req.socket.destroy());
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('retry-after'), '5');
    const body = (await res.json()) as { error: string; message: string };
    assert.equal(body.error, 'MCP_GATEWAY_UNAVAILABLE');
    assert.match(body.message, /waking up/);
  });

  it('answers 503, not 500, when the gateway returns an error page instead of a decision', async () => {
    const res = await invokeAgainst((_req, reply) => {
      reply.writeHead(500, { 'Content-Type': 'application/json' });
      reply.end(JSON.stringify({ error: 'INTERNAL_MCP_GATEWAY_ERROR' }));
    });
    assert.equal(res.status, 503);
    assert.equal(((await res.json()) as { error: string }).error, 'MCP_GATEWAY_UNAVAILABLE');
  });
});
