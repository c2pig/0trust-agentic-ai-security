import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Columns2, Compass, ListChecks, Monitor, RotateCcw, Shield } from 'lucide-react';
import {
  LocatedStepBanner,
  RoleSwitcherBar,
  SegmentedControl,
  WorkbenchHeader,
  XRayTelemetryDrawer,
  useVerifiedUser,
  type ObservabilitySpan,
  type RoleSeatItem
} from '@c2pig/lab-shell';
import {
  AGENT_ACTIONS,
  AGENT_USERS,
  type AgentActionId,
  type AgentUserId,
  type GatewaySessionState,
  type GuardrailPolicies,
  type InvokeActionResponse,
  type McpToolName,
  type TelemetryEvent
} from '../contracts/agenticAiContract.ts';
import {
  FinCoreAgentPane,
  type ChatTurnMessage
} from '../components/agentic-ai/FinCoreAgentPane.tsx';
import { ForensicDrawer } from '../components/agentic-ai/ForensicDrawer.tsx';
import {
  McpGatewayControlPlane,
  type ControlPlaneTab
} from '../components/agentic-ai/McpGatewayControlPlane.tsx';
import { buildMissionCards, MissionBar } from '../components/agentic-ai/MissionBar.tsx';
import { PlatformCompare } from '../components/agentic-ai/PlatformCompare.tsx';
import { GuidedMode, type GuidedResult } from '../components/agentic-ai/GuidedMode.tsx';
import {
  GUIDED_MISSIONS,
  newlyDone,
  requestFailedResult,
  type GuidedStep
} from '../guided/guidedMissions.ts';
import { hasSeenTour, startLabTour, type LabMode } from '../guided/labTour.ts';

type ViewMode = 'split' | 'agent' | 'control-plane';
type MobileSeatId = 'fincore-agent' | 'ai-secops';

const MODE_KEY = 'agentic-ai.labMode';

function readStoredMode(): LabMode {
  try {
    const stored = window.localStorage.getItem(MODE_KEY);
    return stored === 'self-drive' || stored === 'free' ? 'self-drive' : 'guided';
  } catch {
    return 'guided';
  }
}

function createFreshSessionId(): string {
  return `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function createEmptyInitialState(sessionId: string): GatewaySessionState {
  return {
    sessionId,
    policies: {
      blockPersonalPat: false,
      promptInjectionShield: false,
      toolSchemaPinning: false,
      dlpCanaryGuard: true,
      autoLoopBreaker: false
    },
    killSwitch: {
      frozenTools: {
        get_order_status: false,
        summarize_ticket: false,
        draft_reply: false,
        export_customers: false
      },
      revokedUsers: {
        'sarah.chen': false,
        'devon.park': false
      },
      globalQuarantine: false
    },
    events: [],
    missionAudit: {
      m1: { patBlocked401: false, oboAllowed200: false, passed: false },
      m2: { attackBlocked403: false, cleanTicketAllowed200: false, passed: false },
      m3: {
        sarahExploitBlocked: false,
        devonOrderAllowed200: false,
        blastRadiusViolation: false,
        passed: false
      },
      m4: {
        loopBreakerEnabled: false,
        globalQuarantineArmed: false,
        canaryOrLoopHalted: false,
        passed: false
      }
    },
    updatedAt: new Date().toISOString()
  };
}

export const AgenticAiGatewayPage: React.FC = () => {
  const [sessionId] = useState<string>(() => createFreshSessionId());
  const [state, setState] = useState<GatewaySessionState>(() => createEmptyInitialState(sessionId));
  const [activeUserId, setActiveUserId] = useState<AgentUserId>('sarah.chen');
  const [viewMode, setViewMode] = useState<ViewMode>('split');
  const [mobileSeat, setMobileSeat] = useState<MobileSeatId>('fincore-agent');
  const [controlTab, setControlTab] = useState<ControlPlaneTab>('telemetry');
  const [inspectedEvent, setInspectedEvent] = useState<TelemetryEvent | null>(null);
  const [chatByUser, setChatByUser] = useState<Record<AgentUserId, ChatTurnMessage[]>>({
    'sarah.chen': [],
    'devon.park': []
  });
  const [spans, setSpans] = useState<ObservabilitySpan[]>([]);
  const [busy, setBusy] = useState(false);
  const [labMode, setLabMode] = useState<LabMode>(readStoredMode);
  const [missionIndex, setMissionIndex] = useState(0);
  const [completedSteps, setCompletedSteps] = useState<ReadonlySet<string>>(() => new Set());
  const [latchedAssertions, setLatchedAssertions] = useState<ReadonlySet<string>>(() => new Set());
  const [lastResult, setLastResult] = useState<GuidedResult | null>(null);
  const [stepResults, setStepResults] = useState<Record<string, GuidedResult>>({});
  const [located, setLocated] = useState<{ ids: string[]; from: string; nonce: number } | null>(null);
  const [expandSignal, setExpandSignal] = useState(0);

  const verifiedUser = useVerifiedUser();
  const secConsultantName = verifiedUser.name || 'Alex Rivera';

  const recordSpan = useCallback(
    (method: string, path: string, status: number, latencyMs: number, traceparent: string, summary: Record<string, unknown>) => {
      const parts = traceparent.split('-');
      const span: ObservabilitySpan = {
        id: `sp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        traceparent,
        trace_id: parts[1] || '00000000000000000000000000000000',
        span_id: parts[2] || '0000000000000000',
        parent_span_id: '0000000000000000',
        session_id: sessionId,
        method,
        path,
        status,
        latency_ms: latencyMs,
        timestamp: new Date().toISOString(),
        otlp_export: 'configured',
        redacted_auth_header: null,
        redaction_applied: false,
        execution_origin: 'cloudflare-edge',
        response_summary: summary
      };
      setSpans((prev) => [span, ...prev].slice(0, 40));
    },
    [sessionId]
  );

  const fetchState = useCallback(async () => {
    const start = performance.now();
    try {
      const res = await fetch(`/api/agentic-ai/state?session=${encodeURIComponent(sessionId)}`, {
        headers: { 'X-Session-Id': sessionId },
        cache: 'no-store'
      });
      if (res.ok) {
        const data = (await res.json()) as GatewaySessionState;
        setState(data);
        recordSpan(
          'GET',
          '/api/agentic-ai/state',
          res.status,
          Math.max(1, Math.round(performance.now() - start)),
          res.headers.get('traceparent') || '00-00000000000000000000000000000000-0000000000000000-01',
          { events: data.events.length }
        );
      }
    } catch {
      // Ignore transient load errors
    }
  }, [sessionId, recordSpan]);

  useEffect(() => {
    void fetchState();
  }, [fetchState]);

  const handleSelectUser = (nextUserId: AgentUserId) => {
    setActiveUserId(nextUserId);
  };

  const dispatchChatInvocation = async (params: {
    actionId?: AgentActionId;
    prompt?: string;
    displayPrompt: string;
    userId?: AgentUserId;
  }): Promise<InvokeActionResponse | null> => {
    const targetUserId = params.userId ?? activeUserId;
    if (params.userId) setActiveUserId(params.userId);
    const user = AGENT_USERS[targetUserId];
    const nowLabel = new Date().toLocaleTimeString();
    setChatByUser((prev) => ({
      ...prev,
      [targetUserId]: [
        ...prev[targetUserId],
        {
          id: `usr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
          kind: 'user',
          userName: user.name,
          userDepartment: user.department,
          timestamp: nowLabel,
          text: params.displayPrompt
        }
      ]
    }));

    setBusy(true);
    const start = performance.now();
    try {
      const res = await fetch('/api/agentic-ai/invoke', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Session-Id': sessionId
        },
        body: JSON.stringify({
          session_id: sessionId,
          userId: targetUserId,
          ...(params.actionId ? { actionId: params.actionId } : {}),
          ...(params.prompt ? { prompt: params.prompt } : {})
        })
      });
      const data = (await res.json().catch(() => null)) as InvokeActionResponse | null;
      if (data && data.state) {
        setState(data.state);
        setChatByUser((prev) => ({
          ...prev,
          [targetUserId]: [
            ...prev[targetUserId],
            {
              id: `ast_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
              kind: 'assistant',
              timestamp: new Date().toLocaleTimeString(),
              text: data.assistantReply || data.message,
              response: data
            }
          ]
        }));
        recordSpan(
          'POST',
          '/api/agentic-ai/invoke',
          res.status,
          Math.max(1, Math.round(performance.now() - start)),
          data.event?.traceparent ||
            res.headers.get('traceparent') ||
            '00-00000000000000000000000000000000-0000000000000000-01',
          { actionId: params.actionId || 'custom_chat_prompt', outcomeCode: data.outcomeCode }
        );
        return data;
      }
      // No decision came back (for example the gateway is still waking up): say so instead of leaving the chat silent.
      setChatByUser((prev) => ({
        ...prev,
        [targetUserId]: [
          ...prev[targetUserId],
          {
            id: `ast_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
            kind: 'assistant',
            timestamp: new Date().toLocaleTimeString(),
            text: data?.message || 'The lab did not answer this request. Try again in a few seconds.'
          }
        ]
      }));
      return null;
    } finally {
      setBusy(false);
    }
  };

  const handleInvokeAction = async (actionId: AgentActionId) => {
    const action = AGENT_ACTIONS.find((a) => a.id === actionId);
    await dispatchChatInvocation({
      actionId,
      displayPrompt: action?.samplePrompt || action?.label || actionId
    });
  };

  const handleSendPrompt = async (prompt: string) => {
    await dispatchChatInvocation({
      prompt,
      displayPrompt: prompt
    });
  };

  const handleTogglePolicy = async (key: keyof GuardrailPolicies, value: boolean): Promise<boolean> => {
    setBusy(true);
    const start = performance.now();
    try {
      const res = await fetch('/api/agentic-ai/policy', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Session-Id': sessionId
        },
        body: JSON.stringify({ session_id: sessionId, policies: { [key]: value } })
      });
      if (res.ok) {
        const next = (await res.json()) as GatewaySessionState;
        setState(next);
        recordSpan(
          'POST',
          '/api/agentic-ai/policy',
          res.status,
          Math.max(1, Math.round(performance.now() - start)),
          res.headers.get('traceparent') || '00-00000000000000000000000000000000-0000000000000000-01',
          { [key]: value }
        );
      }
      return res.ok;
    } finally {
      setBusy(false);
    }
  };

  const handleToggleKillSwitch = async (patch: {
    level: 1 | 2 | 3;
    toolName?: McpToolName;
    userId?: AgentUserId;
    active: boolean;
  }): Promise<boolean> => {
    setBusy(true);
    const start = performance.now();
    try {
      const res = await fetch('/api/agentic-ai/kill-switch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Session-Id': sessionId
        },
        body: JSON.stringify({ session_id: sessionId, ...patch })
      });
      if (res.ok) {
        const next = (await res.json()) as GatewaySessionState;
        setState(next);
        recordSpan(
          'POST',
          '/api/agentic-ai/kill-switch',
          res.status,
          Math.max(1, Math.round(performance.now() - start)),
          res.headers.get('traceparent') || '00-00000000000000000000000000000000-0000000000000000-01',
          patch
        );
      }
      return res.ok;
    } finally {
      setBusy(false);
    }
  };

  const handleReset = async (): Promise<boolean> => {
    setBusy(true);
    try {
      const res = await fetch('/api/agentic-ai/reset', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Session-Id': sessionId
        },
        body: JSON.stringify({ session_id: sessionId })
      });
      if (res.ok) {
        const fresh = (await res.json()) as GatewaySessionState;
        setState(fresh);
        setChatByUser({ 'sarah.chen': [], 'devon.park': [] });
        setInspectedEvent(null);
      }
      return res.ok;
    } finally {
      setBusy(false);
    }
  };

  const runGuidedStep = async (step: GuidedStep) => {
    const mission = GUIDED_MISSIONS[missionIndex];
    if (!mission) return;
    let result: Omit<GuidedResult, 'stepId' | 'missionId'> | null = null;
    const run = step.run;
    try {
    if (run.type === 'policy') {
      for (const [key, value] of Object.entries(run.patch)) {
        await handleTogglePolicy(key as keyof GuardrailPolicies, value as boolean);
      }
      result = { code: step.resultCode || 'APPLIED', tone: 'ok', text: step.resultNote || '' };
    } else if (run.type === 'kill') {
      await handleToggleKillSwitch({ level: run.level, toolName: run.toolName, userId: run.userId, active: true });
      result = { code: step.resultCode || 'APPLIED', tone: 'ok', text: step.resultNote || '' };
    } else {
      const action = AGENT_ACTIONS.find((a) => a.id === run.actionId);
      const data = await dispatchChatInvocation({
        actionId: run.actionId,
        userId: run.userId,
        displayPrompt: action?.samplePrompt || action?.label || run.actionId
      });
      if (data) {
        result = {
          code: `${data.httpStatus} ${data.outcomeCode}`,
          tone: data.event?.decision === 'BLOCKED' ? 'block' : 'ok',
          text: data.assistantReply || data.message
        };
      } else {
        result = requestFailedResult();
      }
    }
    } catch (err) {
      result = requestFailedResult(err);
    }
    if (result) {
      const full = { ...result, stepId: step.id, missionId: mission.id };
      setLastResult(full);
      setStepResults((prev) => ({ ...prev, [step.id]: full }));
    }
  };

  const handleNextMission = async () => {
    await handleReset();
    setLastResult(null);
    setMissionIndex((i) => i + 1);
  };

  const handleRestartMission = async () => {
    const mission = GUIDED_MISSIONS[missionIndex];
    await handleReset();
    setLastResult(null);
    if (mission) {
      setCompletedSteps((prev) => {
        const next = new Set(prev);
        mission.steps.forEach((st) => next.delete(st.id));
        return next;
      });
      setStepResults((prev) => {
        const next = { ...prev };
        mission.steps.forEach((st) => delete next[st.id]);
        return next;
      });
    }
  };

  const handleReplay = async () => {
    await handleReset();
    setLastResult(null);
    setCompletedSteps(new Set());
    setStepResults({});
    setMissionIndex(0);
  };

  // "Where" on a guided step: open Self-drive on the tab or persona that holds the working control and highlight it.
  const handleLocate = (step: GuidedStep) => {
    const target = step.locate;
    setViewMode('split');
    if (target.pane === 'agent') {
      setActiveUserId(target.userId);
      setMobileSeat('fincore-agent');
      setExpandSignal((n) => n + 1);
    } else {
      setControlTab(target.tab);
      setMobileSeat('ai-secops');
    }
    changeMode('self-drive');
    setLocated({ ids: target.focusIds, from: step.label, nonce: Date.now() });
  };

  const changeMode = (mode: LabMode) => {
    if (mode === 'guided') setLocated(null);
    setLabMode(mode);
    try {
      window.localStorage.setItem(MODE_KEY, mode);
    } catch {
      // The choice just is not remembered.
    }
  };

  // Highlight the located control once Self-drive has rendered it.
  useEffect(() => {
    if (!located || labMode !== 'self-drive') return;
    let cleanup: (() => void) | null = null;
    const timer = window.setTimeout(() => {
      const els = located.ids
        .map((id) => document.querySelector<HTMLElement>(`[data-focus="${id}"]`))
        .filter((el): el is HTMLElement => el !== null);
      els.forEach((el) => el.classList.add('is-located'));
      els[0]?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      const clear = window.setTimeout(() => els.forEach((el) => el.classList.remove('is-located')), 6000);
      cleanup = () => {
        window.clearTimeout(clear);
        els.forEach((el) => el.classList.remove('is-located'));
      };
    }, 250);
    return () => {
      window.clearTimeout(timer);
      cleanup?.();
    };
  }, [located, labMode, controlTab, activeUserId]);

  // Guided progress latches: a step stays done once the gateway has confirmed it.
  useEffect(() => {
    const mission = GUIDED_MISSIONS[missionIndex];
    if (!mission) return;
    const add = newlyDone(mission, state, completedSteps);
    if (add.length > 0) setCompletedSteps((prev) => new Set([...prev, ...add]));
  }, [state, missionIndex, completedSteps]);

  // Self-drive mission cards latch too, so a later step cannot turn an earned mission red.
  useEffect(() => {
    const earned = buildMissionCards(state.missionAudit).flatMap((c) => c.assertions.filter((a) => a.ok).map((a) => a.key));
    if (earned.some((k) => !latchedAssertions.has(k))) {
      setLatchedAssertions((prev) => new Set([...prev, ...earned]));
    }
  }, [state.missionAudit, latchedAssertions]);

  // First visit: open the orientation tour once.
  const tourLaunchedRef = useRef(false);
  useEffect(() => {
    if (hasSeenTour()) return;
    const timer = window.setTimeout(() => {
      if (tourLaunchedRef.current) return;
      tourLaunchedRef.current = true;
      startLabTour(labMode);
    }, 600);
    return () => window.clearTimeout(timer);
  }, [labMode]);

  const badEventsCount = state.events.filter((e) => e.category === 'bad').length;
  const mobileSeats: RoleSeatItem<MobileSeatId>[] = [
    {
      id: 'fincore-agent',
      name: activeUserId === 'sarah.chen' ? 'Sarah Chen' : 'Devon Park',
      roleLabel: 'Op/Eng · FinCore AI Agent',
      appLabel: 'FinCore Agent Task Screen'
    },
    {
      id: 'ai-secops',
      name: secConsultantName,
      roleLabel: 'AI Security Consultant',
      appLabel: 'MCP Security Gateway',
      isAssignedSecurityRole: true,
      badge:
        badEventsCount > 0
          ? { text: `${badCountLabel(badEventsCount)}`, tone: 'crimson', pulse: true }
          : null
    }
  ];

  const showAgentDesktop = viewMode === 'split' || viewMode === 'agent';
  const showControlDesktop = viewMode === 'split' || viewMode === 'control-plane';

  return (
    <div className="wb-shell">
      <WorkbenchHeader
        title="0trust.dev · Agentic AI Security"
        icon={<Shield size={18} style={{ color: 'var(--accent-primary)', flexShrink: 0 }} />}
        backHref="/"
        backLabel="All Labs"
        actions={
          <>
            <SegmentedControl<LabMode>
              id="tour-mode-switch"
              ariaLabel="Lab mode"
              value={labMode}
              onChange={changeMode}
              options={[
                { id: 'guided', label: 'Guided', icon: <ListChecks size={14} /> },
                { id: 'self-drive', label: 'Self-drive', icon: <Columns2 size={14} /> }
              ]}
            />
            {labMode === 'self-drive' && (
              <SegmentedControl<ViewMode>
                className="wb-desktop-only"
                ariaLabel="Workspace layout mode"
                value={viewMode}
                onChange={setViewMode}
                options={[
                  { id: 'split', label: 'Split View', icon: <Columns2 size={14} /> },
                  { id: 'agent', label: 'Agent Only', icon: <Monitor size={14} /> },
                  { id: 'control-plane', label: 'Control Plane', icon: <Shield size={14} /> }
                ]}
              />
            )}
            <div id="tour-lab-controls" style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => startLabTour(labMode)}>
                <Compass size={14} />
                <span>Lab Tour</span>
              </button>
              {labMode === 'self-drive' && (
                <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={handleReset}>
                  <RotateCcw size={13} />
                  <span>Reset Session</span>
                </button>
              )}
            </div>
          </>
        }
      />

      {labMode === 'guided' ? (
        <GuidedMode
          missions={GUIDED_MISSIONS}
          missionIndex={missionIndex}
          completed={completedSteps}
          busy={busy}
          lastResult={lastResult}
          stepResults={stepResults}
          onRunStep={runGuidedStep}
          onLocate={handleLocate}
          onNextMission={handleNextMission}
          onRestartMission={handleRestartMission}
          onOpenSelfDrive={() => changeMode('self-drive')}
          onReplay={handleReplay}
        />
      ) : (
        <>
          <MissionBar missionAudit={state.missionAudit} latched={latchedAssertions} />
          <div className="wb-container">
            <PlatformCompare sessionId={sessionId} />
          </div>

          {located && (
            <LocatedStepBanner from={located.from} onBack={() => changeMode('guided')} />
          )}

          <div className="wb-container wb-mobile-switcher">
            <RoleSwitcherBar
              seats={mobileSeats}
              activeSeatId={mobileSeat}
              onSelectSeat={setMobileSeat}
              currentUserName={verifiedUser.name}
              ariaLabel="Switch between FinCore Agent and MCP Gateway Control Plane"
            />
          </div>

          <main className="wb-container wb-workspace">
            <div className={viewMode === 'split' ? 'wb-split-grid' : 'wb-single-grid'}>
              {showAgentDesktop && (
                <div id="tour-agent-pane" className={mobileSeat === 'fincore-agent' ? '' : 'wb-hidden-mobile'}>
                  <FinCoreAgentPane
                    activeUserId={activeUserId}
                    onSelectUser={handleSelectUser}
                    onInvokeAction={handleInvokeAction}
                    onSendPrompt={handleSendPrompt}
                    chatByUser={chatByUser}
                    busy={busy}
                    expandSignal={expandSignal}
                  />
                </div>
              )}

              {showControlDesktop && (
                <div id="tour-control-plane" className={mobileSeat === 'ai-secops' ? '' : 'wb-hidden-mobile'}>
                  <McpGatewayControlPlane
                    state={state}
                    secConsultantName={secConsultantName}
                    activeTab={controlTab}
                    onChangeTab={setControlTab}
                    onInspectEvent={setInspectedEvent}
                    onTogglePolicy={handleTogglePolicy}
                    onToggleKillSwitch={handleToggleKillSwitch}
                    busy={busy}
                  />
                </div>
              )}
            </div>
          </main>
        </>
      )}

      <ForensicDrawer
        event={inspectedEvent}
        killSwitch={state.killSwitch}
        busy={busy}
        onClose={() => setInspectedEvent(null)}
        onToggleKillSwitch={handleToggleKillSwitch}
        onJumpToContainment={() => {
          if (viewMode === 'agent') setViewMode('split');
          setMobileSeat('ai-secops');
          setControlTab('kill-switch');
        }}
      />

      <XRayTelemetryDrawer
        spans={spans}
        onClear={() => setSpans([])}
      />
    </div>
  );
};

function badCountLabel(count: number): string {
  return `${count} Alert${count === 1 ? '' : 's'}`;
}
