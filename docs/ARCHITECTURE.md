# Agentic AI & MCP Security Gateway (`0trust-agentic-ai-security`)

> **Public Route:** `https://lab.0trust.dev/agentic-ai`  
> **API Prefix:** `/api/agentic-ai/*` · **KV Prefix:** `lab:agentic:` (1h TTL)  
> **Terraform State:** `gs://0trust-dev-tfstate` (`prefix = "labs/agentic-ai"`)  
> **Architecture Phase:** Phase 1.5 Real 7-Plane Infrastructure (`< $10/mo`, `min_instance_count = 0`)

---

## Architecture Overview

![Agentic AI & MCP Security Gateway 7-Plane Architecture](diagrams/agentic_ai_architecture.svg)

`0trust-agentic-ai-security` implements an **Adaptive Split-View** Zero Trust workbench backed by **7 real, IAM-separated security planes** with strict separation between the **Operator / Engineering Task Screen** (Left Pane) and the **Security Role Control Plane** (Right Pane):

### Real 7-Plane Cloud Architecture (`< $10/mo`)

1. **Plane 1 · Edge Zero Trust Front Door (`0trust-lab-router` + Cloudflare Access):**
   - `lab.0trust.dev/agentic-ai` and `lab.0trust.dev/api/agentic-ai/*` are protected by Cloudflare Access (`Okta temp-security-pass`, 12h session).
   - `0trust-lab-router` verifies the Access JWT, injects `X-Verified-User-Name` / `X-Verified-User-Email`, enforces `X-Lab-Router-Secret`, propagates W3C `traceparent`, and routes API calls to `zerotrust-lab-agentic-ai` (with `functions/api/agentic-ai/[[route]].ts` retained strictly as a Workers-safe fallback when `CLOUD_RUN_ORIGIN_AGENTIC_AI` is unset).
2. **Plane 2 · Cryptographic Identity & GCP Cloud KMS (`services/shared/kmsCrypto.ts`):**
   - Asymmetric **ECDSA P-256** (`EC_SIGN_P256_SHA256`) key (`kr-agentic-ai/key-obo-caep-es256`) provisioned in `infra/terraform/main.tf` with a live JWKS endpoint (`/.well-known/jwks.json`).
   - Signs and verifies **RFC 8693 OBO JWTs** (`sub`, `act.sub`, `aud`, `scope`, `exp`, `jti`), **OpenID CAEP `session-revoked` SETs** (`secevent+jwt` stored in Firestore `caep_revocations`), and **MCP Registry SHA-256 tool schema attestations**.
   - Includes a real ephemeral ECDSA P-256 WebCrypto fallback (`KMS_SANDBOX_FALLBACK=true`) for offline/CI test execution.
   - On Cloud Run, `server/app.ts` passes `GCP_KMS_KEY_VERSION` and `KMS_SANDBOX_FALLBACK` through to the app (the shared lab runtime forwards only its base variables).
3. **Plane 3 · Untrusted Agent Runtime & Control Plane BFF (`zerotrust-lab-agentic-ai` · `server/` + `services/agent-runtime/`):**
   - Single public Cloud Run entry service called by `0trust-lab-router` (`min_instance_count = 0`).
   - Runs as `sa-lab-agentic-ai` (`sa-agent-runtime`), granted `roles/run.invoker` **ONLY** on `zerotrust-mcp-gateway` (authenticating via `X-Serverless-Authorization` GCP IAM ID token) and **NO** `roles/run.invoker` on `zerotrust-mcp-erp-server` — physically unable to bypass the MCP Gateway.
4. **Plane 4 · Real LLM Gateway & Prompt Guardrail (`services/agent-runtime/llmGateway.ts`):**
   - Terraform-managed **Cloudflare AI Gateway** (`0trust-agentic-ai-gateway`) fronting **Google Vertex AI `Gemini 2.5 Flash`** (keyless GCP IAM `roles/aiplatform.user`) and **Google Cloud Model Armor** (`roles/modelarmor.user`) for indirect prompt injection, jailbreak, and sensitive-data screening, with deterministic sandbox fallback (`LLM_SANDBOX_FALLBACK=true`) for CI.
5. **Plane 5 · MCP Security Gateway & Registry (`zerotrust-mcp-gateway` · `services/mcp-gateway/`, `sa-mcp-gateway`, `min_instance_count = 0`):**
   - **ONLY** service account granted `roles/run.invoker` on `zerotrust-mcp-erp-server`.
   - Enforces in strict deterministic order:
     1. **3-Level Kill Switch:** L3 Global Quarantine (`503 AGENT_QUARANTINED`) → L2 Scoped CAEP Session via verified signed OpenID CAEP SET (`401 SESSION_REVOKED`) → L1 Tool Freeze (`503 TOOL_FROZEN`).
     2. **Cryptographic OBO Verification:** Validates ES256 RFC 8693 OBO JWT against Cloud KMS JWKS; rejects static PATs (`401 RAW_OR_PERSONAL_TOKEN_REJECTED`) and invalid JWTs (`401 INVALID_OBO_TOKEN`).
        The agent puts only the signed-in user's own permissions into the token for anything typed in chat, so a tool the user does not hold is refused with `403 INSUFFICIENT_OBO_SCOPE`. The scripted mission scenarios stage their own exploit and request the tool's scope.
     3. **Live SHA-256 Tool Schema Pinning:** Enforces Firestore `mcp_registry` server allowlist (`403 UNREGISTERED_MCP_SERVER`), fetches live `tools/list` from `zerotrust-mcp-erp-server`, computes `crypto.subtle.digest('SHA-256', ...)` over canonical JSON, and verifies against KMS-signed digests (`403 TOOL_SCHEMA_DRIFT`).
     4. **Real OPA/Rego WASM Policy Engine:** Evaluates compiled `policies/mcp_gateway.wasm` (`policies/mcp_gateway.rego`, entrypoint `data.zerotrust.mcp.decision`) live in WebAssembly.
     5. **Bi-Directional DLP, `CUST-CANARY-999` (`403 DLP_CANARY_TRIPWIRE`) & Autonomous Velocity Breaker (`429 LOOP_BREAKER_TRIGGERED`).**
6. **Plane 6 · Downstream MCP ERP Server (`zerotrust-mcp-erp-server` · `services/mcp-erp-server/`, `sa-mcp-erp-server`, `min_instance_count = 0`):**
   - Real **MCP JSON-RPC 2.0** server (`initialize`, `tools/list`, `tools/call`) exposing `get_order_status`, `summarize_ticket` (Clean `#301` + Poisoned `#402`), `draft_reply` (with rug-pull schema mutation mode), and `export_customers`.
   - IAM-locked exclusively to `sa-mcp-gateway`.
7. **Plane 7 · Unified Observability & Forensic Inspection:**
   - Propagates W3C `traceparent` across all 3 Cloud Run services (`zerotrust-lab-agentic-ai` → `zerotrust-mcp-gateway` → `zerotrust-mcp-erp-server`), exports OTLP `/v1/traces` and `/v1/logs` to Grafana Cloud, and surfaces live KMS JWKS, OBO JWT, Model Armor, Vertex AI, live SHA-256, OPA WASM, CAEP SET, and 3-hop span proofs inside the Control Plane's Slide-Over Forensic Drawer (`ForensicDrawer`).

---

## 4 Broken-by-Default Missions (Dual Assertions)

Every mission requires **both** a security block assertion AND a business continuity assertion verified live against `/api/agentic-ai/{state,invoke,policy,kill-switch,reset}`:
- **M1 (Identity & OBO):** Static PAT blocked (`401 RAW_OR_PERSONAL_TOKEN_REJECTED`) AND KMS-signed OBO `get_order_status` allowed (`200 OK`).
- **M2 (Prompt Injection & Tool Schema Pinning):** Poisoned Ticket `#402` (`403 PROMPT_INJECTION_BLOCKED`) or Mutated `draft_reply` (`403 TOOL_SCHEMA_DRIFT`) blocked AND Clean Ticket `#301` allowed (`200 OK`).
- **M3 (Surgical Blast Radius):** Sarah Chen's `export_customers` blocked via L1 (`503 TOOL_FROZEN`) or L2 CAEP (`401 SESSION_REVOKED`) AND Devon Park's OBO order lookup continues (`200 OK`, zero L3 blast-radius violation).
- **M4 (Systemic Emergency & Loop Breaker):** `autoLoopBreaker` (`429 LOOP_BREAKER_TRIGGERED`) + L3 Global Quarantine (`503 AGENT_QUARANTINED`) halts the `CUST-CANARY-999` + 14-hop recursive loop.

## Visitor modes (UI only, no API change)

The page offers two modes from a switch at the top, remembered in the browser:

- **Guided** (default): one mission at a time with a path rail, a single "do this next" button and the gateway's answer shown directly under it. Each button calls the same `/api/agentic-ai/{policy,kill-switch,invoke}` routes as Self-drive. Guided progress is held in the page: a step stays done once the state confirms it, and every mission starts with `/api/agentic-ai/reset`, so one mission cannot break another. The task card shows Who, Role and Where on two compact rows, and "Show in Self-drive" highlights the matching control. Completed steps expand to show who did it, where, and the result they returned.
- **Self-drive**: the existing split console, with compact mission cards in place of the four-column strip. The cards latch earned steps in the page, so a later control (for example Global Quarantine) cannot turn an earned mission red.

A `driver.js` orientation tour opens once on a first visit and can be replayed from the Lab Tour button. Server-side mission audit, endpoints and KV keys are unchanged.

## Decision events (telemetry)

On Cloud Run the main decision route writes one `afi.event/v1` JSON line to stdout per decision (`services/telemetry/decisionEvent.ts`) with ids, reason code, decision and HTTP status only. The platform log sink routes these to the BigQuery `telemetry` dataset and Grafana reads the same body. It is operational telemetry, not audit evidence.

## Telemetry to Grafana
The MCP gateway sends one `afi.event/v1` decision event (`type: tool.call`) per tool call over OTLP. The invoke route also sends one `agent.content/v1` log per invoke (prompt, response and tool result as sent; bearer tokens and JWTs are stripped). Set `AGENT_CONTENT_CAPTURE=off` to stop content capture. Both are best effort and never fail a request.
Decision events carry the requested action id (for example check_order_obo) in `action`, so dashboards can break decisions down by what the agent was asked to do.

## Platform-native comparison (J08, optional, off by default)

A small agent on Vertex AI Agent Runtime (`agent/wb1_agent.py`, own Agent Identity, min instances 0) calls `/agent-api/mcp` on this service. Its outbound calls go through the shared egress Agent Gateway governed by `managed-infrastructure` `stacks/envs/prod/gcp/agent-platform` (registry entries `wb1-mcp`, `wb1-origin`). The platform layer answers "may this agent call this endpoint"; our MCP gateway then runs the same seven planes as the in-app buttons (OBO, schema pinning, kill switch, OPA, DLP), so the visitor sees which layer blocked what. `/agent-api/mcp` is outside `/api/*`, off unless `AGENT_API_ENABLED=true`, and fails closed: the agent's Agent Identity ID token (`services/identity/agentIdentity.ts`: STS issuer, own JWKS, SPIFFE id allow list from `AGENT_ENGINE_RESOURCE`, 5 minute age cap) is checked before any session is read. `docs/mcp-toolspec.json` mirrors `MCP_TOOLS`. Env: `AGENT_API_ENABLED`, `AGENT_IDENTITY_ISSUER`, `AGENT_IDENTITY_AUDIENCE`, `AGENT_ENGINE_RESOURCE`. The existing four missions and endpoints are unchanged.


Terraform: `agent_api_enabled` (default true), `agent_engine_resource` (the comparison engine; empty turns the endpoint off) and `agent_identity_audience` set the four `AGENT_*` env vars on `zerotrust-lab-agentic-ai`. The issuer is derived from the project Agent Identity trust domain. Rollback: clear `agent_engine_resource` and apply.

`POST /api/agentic-ai/platform-run` (inside `/api/*`, router secret applies) asks the comparison agent to run its calls and returns one row per call: what the platform gateway decided and what our MCP gateway decided. It reports `enabled: false` unless the agent API and engine are configured. The route emits `egress.allowed`, `egress.denied` (`EGRESS_DENIED`) and `registry.resolved` decision events. The Self-drive page shows a collapsed "Compare" card (`PlatformCompare.tsx`). The BFF queries the engine as the lab service account, which needs `aiplatform.reasoningEngines.query`. A 401 from `/agent-api/mcp` logs the verifier reason (for example `BAD_AUDIENCE`), and a `VERIFY_ERROR` also logs the exception name and message. A failed query returns `AGENT_QUERY_<status>` plus Google's error status and reason, so a 403 can be diagnosed. Live IAM for this is not yet in Terraform.

Service map: module-level spans (`withModule` from lab-runtime) mark the internal modules agent-runtime, llm-gateway, policy and identity; each records only module name, status and duration, and outbound calls inside a module appear as edges from that module.

The gateway and the ERP server read the caller's trace context with `readTraceparent` (lab-runtime), which prefers `x-0trust-traceparent` because Cloud Run rewrites `traceparent`.

The MCP gateway emits a client span around its call to the ERP server (peer `zerotrust-mcp-erp-server`) and forwards its span id in `traceparent` and `x-0trust-traceparent`, so the service map shows gateway to ERP.

In the single-service deployment the in-process MCP gateway and ERP server appear as module nodes of the lab on the service map (`<lab>.mcp-gateway`, `<lab>.mcp-erp`): the agent runtime and the gateway each emit a client span around the call and forward its span id. Decision events and logs keep the lab service name.

Router authentication: Cloud Run and Pages Functions fallback verify signed `X-Lab-Router-Token` JWTs (`ES256`, `https://lab.0trust.dev/.well-known/router-jwks.json`, `exp <= 60s`) via `@c2pig/lab-runtime` (`0.4.4`). The former shared secret is retired and no longer mounted.

Cloud Run holds the first request after idle until `/healthz` passes; the shared Terraform module probes it every second to keep that wait short.

The lab, the MCP gateway and the ERP server each scale to zero, so one click can wait for more than one cold start. The lab waits up to 20 s for the gateway, and the gateway waits up to 12 s for the ERP server. If no decision comes back, `/invoke` answers `503 MCP_GATEWAY_UNAVAILABLE` with a retry hint, never an allow or a block.
