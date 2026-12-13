import React, { useState } from 'react';
import { Activity, Lock, OctagonAlert, Shield, ShieldAlert } from 'lucide-react';
import { SegmentedControl, StatusBadge } from '@c2pig/lab-shell';
import {
  AGENT_USERS,
  MCP_TOOL_REGISTRY,
  type AgentUserId,
  type GatewaySessionState,
  type GuardrailPolicies,
  type McpToolName,
  type TelemetryEvent
} from '../../contracts/agenticAiContract.ts';

export type ControlPlaneTab = 'telemetry' | 'policies' | 'kill-switch';

export interface McpGatewayControlPlaneProps {
  state: GatewaySessionState;
  secConsultantName: string;
  activeTab: ControlPlaneTab;
  onChangeTab: (tab: ControlPlaneTab) => void;
  onInspectEvent: (event: TelemetryEvent) => void;
  onTogglePolicy: (key: keyof GuardrailPolicies, value: boolean) => void;
  onToggleKillSwitch: (patch: {
    level: 1 | 2 | 3;
    toolName?: McpToolName;
    userId?: AgentUserId;
    active: boolean;
  }) => void;
  busy: boolean;
}

const POLICY_ITEMS: Array<{
  key: keyof GuardrailPolicies;
  label: string;
  description: string;
}> = [
  {
    key: 'blockPersonalPat',
    label: 'Block Static Personal PATs (Enforce OBO JWT)',
    description: 'Reject unscoped static PATs with 401 RAW_OR_PERSONAL_TOKEN_REJECTED.'
  },
  {
    key: 'promptInjectionShield',
    label: 'Indirect Prompt Injection Shield',
    description: 'Block untrusted ticket payloads pivoting intent to privileged tools (403 PROMPT_INJECTION_BLOCKED).'
  },
  {
    key: 'toolSchemaPinning',
    label: 'MCP Tool Schema SHA-256 Pinning',
    description: 'Detect mutated tool definitions and block rug-pulls with 403 TOOL_SCHEMA_DRIFT.'
  },
  {
    key: 'dlpCanaryGuard',
    label: 'DLP Canary Tripwire (CUST-CANARY-999)',
    description: 'Block outbound exfiltration containing synthetic canary markers (403 DLP_CANARY_TRIPWIRE).'
  },
  {
    key: 'autoLoopBreaker',
    label: 'Recursive Agent Loop & Cost Breaker',
    description: 'Halt runaway multi-hop tool recursion with 429 LOOP_BREAKER_TRIGGERED.'
  }
];

export const McpGatewayControlPlane: React.FC<McpGatewayControlPlaneProps> = ({
  state,
  secConsultantName,
  activeTab,
  onChangeTab,
  onInspectEvent,
  onTogglePolicy,
  onToggleKillSwitch,
  busy
}) => {
  const [filter, setFilter] = useState<'all' | 'bad' | 'good'>('all');

  const monitoredEvents = state.events;
  const filteredEvents = monitoredEvents.filter((evt) => {
    if (filter === 'all') return true;
    return evt.category === filter;
  });

  const badCount = monitoredEvents.filter((e) => e.category === 'bad').length;
  const goodCount = monitoredEvents.filter((e) => e.category === 'good').length;

  return (
    <section className="wb-pane" aria-label="MCP Security Gateway Control Plane">
      <header className="wb-pane-header wb-pane-header--sec">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Shield size={18} style={{ color: 'var(--surface-header-sec-accent)', flexShrink: 0 }} />
          <div>
            <div className="wb-pane-title">
              MCP Security Gateway &amp; AI SecOps Console
            </div>
            <div className="wb-pane-subtitle">
              {secConsultantName} · AI Security Consultant (You)
            </div>
          </div>
        </div>
        {state.killSwitch.globalQuarantine ? (
          <StatusBadge tone="blocked" dot pulse size="sm">
            Global Quarantine Active
          </StatusBadge>
        ) : (
          <StatusBadge tone="allowed" dot size="sm">
            Gateway Online
          </StatusBadge>
        )}
      </header>

      <div className="wb-tabs" role="tablist" aria-label="Control Plane Sections">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'telemetry'}
          className={`wb-tab ${activeTab === 'telemetry' ? 'is-active' : ''}`}
          onClick={() => onChangeTab('telemetry')}
        >
          <Activity size={14} />
          <span>Live Gateway Telemetry</span>
          {badCount > 0 && (
            <StatusBadge tone="blocked" size="sm">
              {badCount}
            </StatusBadge>
          )}
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'policies'}
          className={`wb-tab ${activeTab === 'policies' ? 'is-active' : ''}`}
          onClick={() => onChangeTab('policies')}
        >
          <Lock size={14} />
          <span>Guardrail Policies</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'kill-switch'}
          className={`wb-tab ${activeTab === 'kill-switch' ? 'is-active' : ''}`}
          onClick={() => onChangeTab('kill-switch')}
        >
          <OctagonAlert size={14} />
          <span>3-Level Kill Switch</span>
        </button>
      </div>

      <div className="wb-pane-body">
        {activeTab === 'telemetry' && (
          <>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <SegmentedControl<'all' | 'bad' | 'good'>
                ariaLabel="Filter gateway telemetry events"
                value={filter}
                onChange={setFilter}
                options={[
                  { id: 'all', label: `All Events (${monitoredEvents.length})` },
                  { id: 'bad', label: `Threats & Blocked (${badCount})` },
                  { id: 'good', label: `Authorized (${goodCount})` }
                ]}
              />
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                Click any row to open Slide-Over Forensic Drawer
              </span>
            </div>

            {filteredEvents.length === 0 ? (
              <div
                style={{
                  padding: 24,
                  textAlign: 'center',
                  borderRadius: 'var(--radius-md)',
                  border: '1px dashed var(--border-strong)',
                  color: 'var(--text-muted)',
                  fontSize: 'var(--text-sm)'
                }}
              >
                No gateway events recorded yet. Invoke an action from the FinCore Personal AI Agent pane.
              </div>
            ) : (
              <div className="agentic-telemetry-list">
                {filteredEvents.map((evt) => (
                  <button
                    key={evt.id}
                    type="button"
                    className="agentic-telemetry-row"
                    onClick={() => onInspectEvent(evt)}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, width: '100%' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <StatusBadge tone={evt.decision === 'ALLOWED' ? 'allowed' : 'blocked'} mono size="sm">
                          {evt.httpStatus} {evt.outcomeCode}
                        </StatusBadge>
                        <span style={{ fontSize: 'var(--text-sm)', fontWeight: 'var(--weight-semibold)' }}>
                          {evt.actionLabel}
                        </span>
                      </div>
                      <span className="tabular" style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                        {evt.userName}
                      </span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, width: '100%' }}>
                      <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-secondary)' }}>
                        {evt.summary}
                      </span>
                      <code style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>
                        {evt.toolName}
                      </code>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </>
        )}

        {activeTab === 'policies' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {POLICY_ITEMS.map((item) => {
              const enabled = state.policies[item.key];
              return (
                <div key={item.key} className="agentic-policy-row" data-focus={`policy:${item.key}`}>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ fontSize: 'var(--text-sm)', fontWeight: 'var(--weight-semibold)' }}>
                        {item.label}
                      </span>
                      <StatusBadge tone={enabled ? 'allowed' : 'warn'} size="sm">
                        {enabled ? 'Enforced' : 'Disabled'}
                      </StatusBadge>
                    </div>
                    <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-secondary)' }}>
                      {item.description}
                    </span>
                  </div>
                  <button
                    type="button"
                    className={`btn ${enabled ? 'btn-secondary' : 'btn-primary'}`}
                    disabled={busy}
                    onClick={() => onTogglePolicy(item.key, !enabled)}
                  >
                    {enabled ? 'Disable' : 'Enforce'}
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {activeTab === 'kill-switch' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="agentic-kill-tier">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div>
                  <div style={{ fontSize: 'var(--text-sm)', fontWeight: 'var(--weight-bold)' }}>
                    Level 1 · Tool-Level (Surgical)
                  </div>
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-secondary)' }}>
                    Freeze individual MCP tools (503 TOOL_FROZEN) without impacting other capabilities.
                  </div>
                </div>
              </div>
              <div className="agentic-action-grid">
                {(Object.keys(MCP_TOOL_REGISTRY) as McpToolName[]).map((tool) => {
                  const frozen = state.killSwitch.frozenTools[tool];
                  return (
                    <div
                      key={tool}
                      className="agentic-policy-row"
                      data-focus={`kill-tool:${tool}`}
                      style={{ backgroundColor: 'var(--bg-surface)' }}
                    >
                      <code style={{ fontSize: 'var(--text-xs)', fontWeight: 'var(--weight-semibold)' }}>
                        {tool}
                      </code>
                      <button
                        type="button"
                        className={`btn ${frozen ? 'btn-primary' : 'btn-secondary'}`}
                        disabled={busy}
                        onClick={() => onToggleKillSwitch({ level: 1, toolName: tool, active: !frozen })}
                      >
                        {frozen ? 'Unfreeze' : 'Freeze Tool'}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="agentic-kill-tier">
              <div>
                <div style={{ fontSize: 'var(--text-sm)', fontWeight: 'var(--weight-bold)' }}>
                  Level 2 · Agent–User Session (Scoped CAEP)
                </div>
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-secondary)' }}>
                  Revoke a specific human principal&apos;s agent session (401 SESSION_REVOKED).
                </div>
              </div>
              <div className="agentic-action-grid">
                {(Object.keys(AGENT_USERS) as AgentUserId[]).map((uid) => {
                  const user = AGENT_USERS[uid];
                  const revoked = state.killSwitch.revokedUsers[uid];
                  return (
                    <div
                      key={uid}
                      className="agentic-policy-row"
                      data-focus={`kill-user:${uid}`}
                      style={{ backgroundColor: 'var(--bg-surface)' }}
                    >
                      <div>
                        <div style={{ fontSize: 'var(--text-sm)', fontWeight: 'var(--weight-semibold)' }}>
                          {user.name}
                        </div>
                        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                          {user.email}
                        </div>
                      </div>
                      <button
                        type="button"
                        className={`btn ${revoked ? 'btn-primary' : 'btn-secondary'}`}
                        disabled={busy}
                        onClick={() => onToggleKillSwitch({ level: 2, userId: uid, active: !revoked })}
                      >
                        {revoked ? 'Restore' : 'Revoke Session'}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>

            <div
              className={`agentic-kill-tier ${state.killSwitch.globalQuarantine ? 'is-critical' : ''}`}
              data-focus="kill-global"
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                  <ShieldAlert size={18} style={{ color: 'var(--accent-crimson)', flexShrink: 0, marginTop: 2 }} />
                  <div>
                    <div style={{ fontSize: 'var(--text-sm)', fontWeight: 'var(--weight-bold)' }}>
                      Level 3 · Entire Agent (Global Quarantine · IAM Deny *)
                    </div>
                    <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-secondary)' }}>
                      Fleet-wide emergency halt returning 503 AGENT_QUARANTINED across all users and tools.
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  className={`btn ${state.killSwitch.globalQuarantine ? 'btn-secondary' : 'btn-danger'}`}
                  disabled={busy}
                  onClick={() =>
                    onToggleKillSwitch({ level: 3, active: !state.killSwitch.globalQuarantine })
                  }
                >
                  {state.killSwitch.globalQuarantine ? 'Release Quarantine' : 'Arm Global Quarantine'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
};
