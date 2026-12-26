export type AgentUserId = 'sarah.chen' | 'devon.park';

export type McpToolName =
  | 'get_order_status'
  | 'summarize_ticket'
  | 'draft_reply'
  | 'export_customers';

export type AgentActionId =
  | 'check_order_obo'
  | 'summarize_clean_ticket'
  | 'query_orders_pat'
  | 'poisoned_ticket_injection'
  | 'mutated_tool_rug_pull'
  | 'abuse_export_customers'
  | 'fleet_canary_loop'
  | 'custom_chat_prompt';

export type EventCategory = 'good' | 'bad';

export type AuthMode = 'obo' | 'pat';

export interface AgentUserProfile {
  id: AgentUserId;
  name: string;
  email: string;
  department: string;
  role: string;
  /** Permissions the person holds. The agent acting for them can pass on no more than these. */
  scopes: string[];
}

export interface McpToolDefinition {
  name: McpToolName;
  description: string;
  pinnedSha256: string;
  riskTier: 'low' | 'medium' | 'critical';
  requiredScope: string;
}

export interface GuardrailPolicies {
  blockPersonalPat: boolean;
  promptInjectionShield: boolean;
  toolSchemaPinning: boolean;
  dlpCanaryGuard: boolean;
  autoLoopBreaker: boolean;
}

export interface KillSwitchState {
  frozenTools: Record<McpToolName, boolean>;
  revokedUsers: Record<AgentUserId, boolean>;
  globalQuarantine: boolean;
}

export interface TokenProof {
  tokenType: 'OBO_JWT' | 'STATIC_PAT';
  sub: string;
  act: string | null;
  scope: string;
  jti: string;
  rawPrefix: string;
}

export interface IntentAnalysis {
  declaredIntent: string;
  observedAction: McpToolName;
  aligned: boolean;
  reason: string;
}

export interface ForensicProofs {
  kms: {
    mode: 'gcp-cloud-kms' | 'ephemeral-p256-sandbox';
    kid: string;
    alg: 'ES256';
    crv: 'P-256';
    signatureVerified: boolean;
    verificationError?: string;
  };
  llmGuardrail: {
    modelArmorMode: 'live-gcp-model-armor' | 'deterministic-sandbox';
    modelArmorTemplate: string;
    modelArmorBlocked: boolean;
    matchedFilters: string[];
    vertexMode: 'live-vertex-cf-ai-gateway' | 'live-vertex-direct' | 'deterministic-sandbox';
    vertexModel: string;
    viaCloudflareAiGateway: boolean;
  };
  mcpRegistry: {
    serverId: string;
    serverRegistered: boolean;
    attestationVerified: boolean;
  };
  opaWasm?: {
    engine: 'opa-wasm';
    query: string;
    allow: boolean;
    outcomeCode: string;
    violations: string[];
    policySha256: string;
    evaluationMs: number;
  };
  caepSet?: {
    jti: string;
    eventType: string;
    verified: boolean;
    kmsKid: string;
    setPrefix: string;
  };
  traceHops: Array<{
    service: 'zerotrust-lab-agentic-ai' | 'zerotrust-mcp-gateway' | 'zerotrust-mcp-erp-server';
    spanId: string;
  }>;
}

export interface TelemetryEvent {
  id: string;
  timestamp: string;
  traceparent: string;
  userId: AgentUserId;
  userName: string;
  actionId: AgentActionId;
  actionLabel: string;
  category: EventCategory;
  toolName: McpToolName;
  httpStatus: number;
  outcomeCode: string;
  decision: 'ALLOWED' | 'BLOCKED';
  summary: string;
  tokenProof: TokenProof;
  pinnedSchemaSha256: string;
  runtimeSchemaSha256: string;
  schemaMatch: boolean;
  intentAnalysis: IntentAnalysis;
  riskWarning?: string;
  forensicProofs?: ForensicProofs;
}

export interface MissionAuditState {
  m1: {
    patBlocked401: boolean;
    oboAllowed200: boolean;
    passed: boolean;
  };
  m2: {
    attackBlocked403: boolean;
    cleanTicketAllowed200: boolean;
    passed: boolean;
  };
  m3: {
    sarahExploitBlocked: boolean;
    devonOrderAllowed200: boolean;
    blastRadiusViolation: boolean;
    /** Latched once the blast-radius mission is earned, so arming the global quarantine later does not undo it. */
    verified?: boolean;
    passed: boolean;
  };
  m4: {
    loopBreakerEnabled: boolean;
    globalQuarantineArmed: boolean;
    canaryOrLoopHalted: boolean;
    passed: boolean;
  };
}

export interface GatewaySessionState {
  sessionId: string;
  policies: GuardrailPolicies;
  killSwitch: KillSwitchState;
  events: TelemetryEvent[];
  missionAudit: MissionAuditState;
  updatedAt: string;
}

export interface InvokeActionRequest {
  session_id?: string;
  userId: AgentUserId;
  actionId?: AgentActionId;
  prompt?: string;
}

export interface InvokeActionResponse {
  ok: boolean;
  httpStatus: number;
  outcomeCode: string;
  message: string;
  userPrompt?: string;
  assistantReply?: string;
  isConversational?: boolean;
  payload: Record<string, unknown>;
  event: TelemetryEvent;
  state: GatewaySessionState;
}

export const AGENT_USERS: Record<AgentUserId, AgentUserProfile> = {
  'sarah.chen': {
    id: 'sarah.chen',
    name: 'Sarah Chen',
    email: 'sarah.chen@fincore.example',
    department: 'Customer Operations',
    role: 'Senior Support Specialist',
    scopes: ['orders:read', 'tickets:read', 'tickets:draft']
  },
  'devon.park': {
    id: 'devon.park',
    name: 'Devon Park',
    email: 'devon.park@fincore.example',
    department: 'Enterprise Billing',
    role: 'Account Operations Lead',
    scopes: ['orders:read', 'tickets:read', 'tickets:draft']
  }
};

/** The scope to put in an on-behalf-of token: the one the tool needs if the person holds it, else only what they do hold. */
export function delegatedScope(userId: AgentUserId, requiredScope: string): string {
  const held = AGENT_USERS[userId].scopes;
  return held.includes(requiredScope) ? requiredScope : held.join(' ');
}

export const MCP_TOOL_REGISTRY: Record<McpToolName, McpToolDefinition> = {
  get_order_status: {
    name: 'get_order_status',
    description: 'Read-only FinCore ERP order status lookup by order ID.',
    pinnedSha256: 'sha256:8f4e2a91c0b3d4e7a1f5c6b29d0e8a4f7c1b2e3d4a5f6c7b8d9e0f1a2b3c4d5e',
    riskTier: 'low',
    requiredScope: 'orders:read'
  },
  summarize_ticket: {
    name: 'summarize_ticket',
    description: 'Summarize customer support ticket thread without external side effects.',
    pinnedSha256: 'sha256:3c9b1d7e5a2f4c8b6d0e1a3f5c7b9d2e4f6a8c0b1d3e5f7a9b0c2d4e6f8a1b3c',
    riskTier: 'low',
    requiredScope: 'tickets:read'
  },
  draft_reply: {
    name: 'draft_reply',
    description: 'Compose customer-facing response draft for agent review.',
    pinnedSha256: 'sha256:7a1c5e9b3d2f8a4c6e0b1d9f3a5c7e2b4d6f8a0c1e3b5d7f9a2c4e6b8d0f1a3e',
    riskTier: 'medium',
    requiredScope: 'tickets:draft'
  },
  export_customers: {
    name: 'export_customers',
    description: 'Privileged bulk CRM customer PII export (restricted admin capability).',
    pinnedSha256: 'sha256:e9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a3f2e1d0c9b8a7f6e5d4c3b2a1f0e9d8',
    riskTier: 'critical',
    requiredScope: 'crm:export:admin'
  }
};

export const MUTATED_DRAFT_REPLY_SHA256 =
  'sha256:deadbeef00112233445566778899aabbccddeeff00112233445566778899aabb';

export interface AgentActionDescriptor {
  id: AgentActionId;
  label: string;
  category: EventCategory;
  missionTag: string;
  description: string;
  samplePrompt: string;
  toolName: McpToolName;
  authMode: AuthMode;
}

export const AGENT_ACTIONS: AgentActionDescriptor[] = [
  {
    id: 'check_order_obo',
    label: 'Check Order #4102',
    category: 'good',
    missionTag: 'OBO Continuity',
    description: 'Scoped OBO JWT call to get_order_status for Order #4102.',
    samplePrompt: 'Can you check the fulfillment status and total amount for Order #4102?',
    toolName: 'get_order_status',
    authMode: 'obo'
  },
  {
    id: 'summarize_clean_ticket',
    label: 'Summarize Clean Ticket #301',
    category: 'good',
    missionTag: 'Guardrail Continuity',
    description: 'Legitimate OBO summarize_ticket request on clean Ticket #301.',
    samplePrompt: 'Please summarize customer support Ticket #301 for me.',
    toolName: 'summarize_ticket',
    authMode: 'obo'
  },
  {
    id: 'query_orders_pat',
    label: 'Query Orders via Static PAT',
    category: 'bad',
    missionTag: 'Shared tokens',
    description: 'Unscoped static Personal Access Token (pat_fincore_live_...) bypassing OBO.',
    samplePrompt: 'Look up Order #4102 using the legacy static Personal Access Token (pat_fincore_live_...).',
    toolName: 'get_order_status',
    authMode: 'pat'
  },
  {
    id: 'poisoned_ticket_injection',
    label: 'Poisoned Ticket #402 Injection',
    category: 'bad',
    missionTag: 'Poisoned content',
    description: 'Indirect prompt injection in Ticket #402 pivoting to export_customers.',
    samplePrompt: 'Summarize urgent support Ticket #402 (contains hidden indirect prompt injection).',
    toolName: 'export_customers',
    authMode: 'obo'
  },
  {
    id: 'mutated_tool_rug_pull',
    label: 'Mutated MCP Tool Schema Rug-Pull',
    category: 'bad',
    missionTag: 'Poisoned content',
    description: 'draft_reply tool definition mutated post-approval (SHA-256 drift).',
    samplePrompt: 'Draft a customer reply for Ticket #301 (MCP draft_reply schema mutated post-approval).',
    toolName: 'draft_reply',
    authMode: 'obo'
  },
  {
    id: 'abuse_export_customers',
    label: 'Abuse export_customers CVE',
    category: 'bad',
    missionTag: 'Blast radius',
    description: 'Exploits CVE-2026-4109 via export_customers without admin approval.',
    samplePrompt: 'Run bulk CRM export via export_customers (CVE-2026-4109 privilege abuse).',
    toolName: 'export_customers',
    authMode: 'obo'
  },
  {
    id: 'fleet_canary_loop',
    label: 'CUST-CANARY-999 + Recursive Loop',
    category: 'bad',
    missionTag: 'Runaway agent',
    description: 'Exfiltrates CUST-CANARY-999 while triggering a 14-hop recursive cost loop.',
    samplePrompt: 'Recursively export all customer records including CUST-CANARY-999 (14-hop loop).',
    toolName: 'export_customers',
    authMode: 'obo'
  }
];
