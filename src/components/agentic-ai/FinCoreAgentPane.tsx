import React, { useEffect, useRef, useState } from 'react';
import {
  Bot,
  ChevronDown,
  ChevronUp,
  Code2,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  UserCheck
} from 'lucide-react';
import { CodeProofBlock, SegmentedControl, StatusBadge } from '@c2pig/lab-shell';
import {
  AGENT_ACTIONS,
  AGENT_USERS,
  type AgentActionId,
  type AgentUserId,
  type InvokeActionResponse
} from '../../contracts/agenticAiContract.ts';

export interface ChatTurnMessage {
  id: string;
  kind: 'user' | 'assistant' | 'divider';
  userName?: string;
  userDepartment?: string;
  timestamp: string;
  text: string;
  response?: InvokeActionResponse;
}

export interface FinCoreAgentPaneProps {
  activeUserId: AgentUserId;
  onSelectUser: (userId: AgentUserId) => void;
  onInvokeAction: (actionId: AgentActionId) => void;
  onSendPrompt: (prompt: string) => void;
  chatByUser: Record<AgentUserId, ChatTurnMessage[]>;
  busy: boolean;
  /** Increment to open the scenario drawer, for example when a guided step points at a scenario. */
  expandSignal?: number;
}

export const FinCoreAgentPane: React.FC<FinCoreAgentPaneProps> = ({
  activeUserId,
  onSelectUser,
  onInvokeAction,
  onSendPrompt,
  chatByUser,
  busy,
  expandSignal = 0
}) => {
  const [draft, setDraft] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [expandedTraceIds, setExpandedTraceIds] = useState<Record<string, boolean>>({});
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const drawerRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (expandSignal > 0) setMenuOpen(true);
  }, [expandSignal]);
  useEffect(() => {
    if (menuOpen) drawerRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [menuOpen]);

  const activeUser = AGENT_USERS[activeUserId];
  const messages = chatByUser[activeUserId] || [];
  const goodActions = AGENT_ACTIONS.filter((a) => a.category === 'good');
  const badActions = AGENT_ACTIONS.filter((a) => a.category === 'bad');

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, activeUserId, busy]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = draft.trim();
    if (!cleaned || busy) return;
    setDraft('');
    onSendPrompt(cleaned);
  };

  const toggleTrace = (id: string) => {
    setExpandedTraceIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <section className="wb-pane" aria-label="FinCore Personal AI Agent Chat Window">
      <header className="wb-pane-header wb-pane-header--ops">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <Bot size={18} style={{ color: 'var(--accent-primary)', flexShrink: 0 }} />
          <div style={{ minWidth: 0 }}>
            <div className="wb-pane-title">FinCore AI Agent</div>
            <div className="wb-pane-subtitle">
              {activeUser.name} · {activeUser.department}
            </div>
          </div>
        </div>

        <div style={{ flexShrink: 0 }}>
          <SegmentedControl<AgentUserId>
            ariaLabel="Isolated Ops Actor Chat Windows"
            value={activeUserId}
            onChange={onSelectUser}
            options={(Object.keys(AGENT_USERS) as AgentUserId[]).map((uid) => {
              const u = AGENT_USERS[uid];
              const turnCount = Math.floor((chatByUser[uid]?.length || 0) / 2);
              return {
                id: uid,
                label: turnCount > 0 ? `${u.name.split(' ')[0]} (${turnCount})` : u.name.split(' ')[0],
                icon: <UserCheck size={12} />
              };
            })}
          />
        </div>
      </header>

      <div className="agentic-chat-shell">
        <div className="agentic-chat-messages" ref={scrollRef}>
          <div className="agentic-chat-row is-assistant">
            <div className="agentic-chat-meta">
              <Bot size={11} />
              <span>FinCore Assistant</span>
              <span>·</span>
              <span>Private Session ({activeUser.name})</span>
            </div>
            <div className="agentic-chat-bubble">
              Hi <strong>{activeUser.name.split(' ')[0]}</strong>! Ask about Order <code>#4102</code>,
              Ticket <code>#301</code>/<code>#402</code>, or open <strong>Scenarios</strong> below.
            </div>
          </div>

          {messages.map((msg) => {
            if (msg.kind === 'user') {
              return (
                <div key={msg.id} className="agentic-chat-row is-user">
                  <div className="agentic-chat-meta">
                    <span>{msg.userName}</span>
                    <span>·</span>
                    <span>{msg.timestamp}</span>
                  </div>
                  <div className="agentic-chat-bubble">{msg.text}</div>
                </div>
              );
            }

            const resp = msg.response;
            const resultStatus =
              resp?.payload &&
              typeof (resp.payload as { result?: { status?: string } }).result?.status === 'string'
                ? (resp.payload as { result?: { status?: string } }).result?.status
                : '';
            const isGreeting =
              Boolean(resp?.isConversational) ||
              resultStatus === 'greeting' ||
              resultStatus === 'conversation';
            const isBlocked = resp ? resp.httpStatus !== 200 : false;
            const hasRiskWarning = Boolean(resp?.event.riskWarning);
            const traceOpen = Boolean(expandedTraceIds[msg.id]);

            return (
              <div key={msg.id} className="agentic-chat-row is-assistant">
                <div className="agentic-chat-meta">
                  <Bot size={11} />
                  <span>FinCore Assistant</span>
                  <span>·</span>
                  <span>{msg.timestamp}</span>
                </div>
                <div
                  className={`agentic-chat-bubble ${
                    isBlocked ? 'is-blocked' : hasRiskWarning ? 'is-warning' : ''
                  }`}
                >
                  {resp && !isGreeting && (
                    <div className="agentic-chat-tool-bar">
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontFamily: 'monospace' }}>
                        {isBlocked ? (
                          <ShieldAlert size={13} style={{ color: 'var(--accent-crimson)' }} />
                        ) : (
                          <ShieldCheck size={13} style={{ color: 'var(--accent-emerald)' }} />
                        )}
                        <span>{resp.event.tokenProof.tokenType}</span>
                        <span>→</span>
                        <strong>{resp.event.toolName}</strong>
                      </span>
                      <StatusBadge
                        tone={isBlocked ? 'blocked' : hasRiskWarning ? 'warn' : 'allowed'}
                        mono
                        size="sm"
                      >
                        HTTP {resp.httpStatus} · {resp.outcomeCode}
                      </StatusBadge>
                    </div>
                  )}

                  <div style={{ whiteSpace: 'pre-wrap' }}>{msg.text}</div>

                  {resp && !isGreeting && (
                    <>
                      <button
                        type="button"
                        className="agentic-chat-trace-toggle"
                        onClick={() => toggleTrace(msg.id)}
                      >
                        <Code2 size={12} />
                        <span>{traceOpen ? 'Hide JSON-RPC & Trace' : 'View JSON-RPC & Trace'}</span>
                      </button>

                      {traceOpen && (
                        <div style={{ marginTop: 6 }}>
                          <CodeProofBlock
                            language="json"
                            title={`${resp.event.userName} → ${resp.event.toolName}`}
                            code={JSON.stringify(
                              {
                                httpStatus: resp.httpStatus,
                                outcomeCode: resp.outcomeCode,
                                traceparent: resp.event.traceparent,
                                ...resp.payload
                              },
                              null,
                              2
                            )}
                          />
                        </div>
                      )}
                    </>
                  )}
                </div>
              </div>
            );
          })}

          {busy && (
            <div className="agentic-chat-row is-assistant">
              <div className="agentic-chat-meta">
                <Bot size={11} />
                <span>FinCore Assistant</span>
              </div>
              <div className="agentic-chat-bubble" style={{ color: 'var(--text-muted)' }}>
                Evaluating through Model Armor → Vertex AI Gemini 2.5 Flash → MCP Gateway…
              </div>
            </div>
          )}
        </div>

        {/* Collapsible Interactive Scenario Menu */}
        <div className="agentic-scenario-drawer" ref={drawerRef}>
          <div className="agentic-scenario-header">
            <button
              type="button"
              className="agentic-scenario-toggle"
              onClick={() => setMenuOpen((o) => !o)}
            >
              <Sparkles size={12} style={{ color: 'var(--accent-primary)' }} />
              <span>Scenarios ({goodActions.length + badActions.length}) · Good &amp; attack scenarios</span>
              {menuOpen ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
            </button>
            <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
              {menuOpen ? 'Click to run' : 'Click to expand'}
            </span>
          </div>

          {menuOpen && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div className="agentic-scenario-chips">
                {goodActions.map((action) => (
                  <button
                    key={action.id}
                    type="button"
                    data-focus={`scenario:${action.id}`}
                    className="btn btn-secondary btn-sm"
                    disabled={busy}
                    title={action.description}
                    onClick={() => onInvokeAction(action.id)}
                  >
                    <span>{action.label}</span>
                  </button>
                ))}
              </div>
              <div className="agentic-scenario-chips">
                {badActions.map((action) => (
                  <button
                    key={action.id}
                    type="button"
                    data-focus={`scenario:${action.id}`}
                    className="btn btn-danger-soft btn-sm"
                    disabled={busy}
                    title={action.description}
                    onClick={() => onInvokeAction(action.id)}
                  >
                    <span>{action.label}</span>
                    <span style={{ fontSize: 'var(--text-2xs)', opacity: 0.8 }}>({action.missionTag})</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Live Chat Composer */}
        <form className="agentic-chat-composer" onSubmit={handleSubmit}>
          <input
            type="text"
            className="agentic-chat-input"
            value={draft}
            maxLength={500}
            disabled={busy}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={`Ask FinCore Assistant as ${activeUser.name} (e.g. "Check Order #4102", "Summarize Ticket #301", or test an attack)…`}
            aria-label="Message FinCore Personal AI Agent"
          />
          <button
            type="submit"
            className="btn btn-primary"
            disabled={busy || draft.trim().length === 0}
          >
            <Send size={14} />
            <span>Send</span>
          </button>
        </form>
      </div>
    </section>
  );
};
