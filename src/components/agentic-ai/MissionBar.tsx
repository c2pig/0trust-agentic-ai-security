import React, { useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { StatusBadge } from '@c2pig/lab-shell';
import type { MissionAuditState } from '../../contracts/agenticAiContract.ts';

export interface MissionAssertion {
  key: string;
  label: string;
  where: string;
  ok: boolean;
}

export interface MissionCardModel {
  id: string;
  name: string;
  goal: string;
  assertions: MissionAssertion[];
}

/** The four missions as the gateway audits them. Keys are stable so the page can latch earned assertions. */
export function buildMissionCards(missionAudit: MissionAuditState): MissionCardModel[] {
  const { m1, m2, m3, m4 } = missionAudit;
  return [
    {
      id: 'shared-tokens',
      name: 'Shared tokens',
      goal: 'Replace a shared personal token with a delegated one.',
      assertions: [
        { key: 'shared-tokens:rejected', label: 'Static token rejected (401)', where: 'Guardrail Policies: turn on Block Static PATs; then Sarah sends the static-token request', ok: m1.patBlocked401 },
        { key: 'shared-tokens:delegated', label: 'Delegated order allowed (200)', where: 'Sarah: Check Order #4102 with her delegated token', ok: m1.oboAllowed200 }
      ]
    },
    {
      id: 'poisoned-content',
      name: 'Poisoned content',
      goal: 'Block hidden instructions and swapped tools.',
      assertions: [
        { key: 'poisoned-content:blocked', label: 'Poisoned ticket and swapped tool blocked (403)', where: 'Guardrail Policies: turn on the Injection Shield and Schema Pinning; then Sarah runs the poisoned ticket', ok: m2.attackBlocked403 },
        { key: 'poisoned-content:clean', label: 'Clean ticket #301 allowed (200)', where: 'Sarah: Summarize Ticket #301', ok: m2.cleanTicketAllowed200 }
      ]
    },
    {
      id: 'blast-radius',
      name: 'Blast radius',
      goal: 'Cut off one tool or one person, not everyone.',
      assertions: [
        { key: 'blast-radius:blocked', label: 'Sarah’s export blocked (503 or 401)', where: '3-Level Kill Switch: freeze export_customers or revoke Sarah; then Sarah runs the export abuse', ok: m3.sarahExploitBlocked },
        {
          key: 'blast-radius:devon',
          label: m3.blastRadiusViolation
            ? 'Devon was blocked by Global Quarantine. Release it, then check the order again'
            : 'Devon’s order allowed (200)',
          where: 'Switch to Devon and Check Order; keep Global Quarantine off for this step',
          ok: m3.devonOrderAllowed200 && !m3.blastRadiusViolation
        }
      ]
    },
    {
      id: 'runaway-agent',
      name: 'Runaway agent',
      goal: 'Halt a loop, then quarantine the agent.',
      assertions: [
        { key: 'runaway-agent:armed', label: 'Loop Breaker on and Global Quarantine armed', where: 'Guardrail Policies: Loop Breaker on; 3-Level Kill Switch: arm Global Quarantine', ok: m4.loopBreakerEnabled && m4.globalQuarantineArmed },
        { key: 'runaway-agent:halted', label: 'Canary and loop halted (503 or 429)', where: 'Sarah: run the Canary and Loop scenario', ok: m4.canaryOrLoopHalted }
      ]
    }
  ];
}

export interface MissionBarProps {
  missionAudit: MissionAuditState;
  /** Assertion keys earned earlier in this session. Progress never goes backwards. */
  latched: ReadonlySet<string>;
}

export const MissionBar: React.FC<MissionBarProps> = ({ missionAudit, latched }) => {
  const [openId, setOpenId] = useState<string | null>(null);
  const cards = buildMissionCards(missionAudit);
  const open = cards.find((c) => c.id === openId) || null;

  return (
    <div className="wb-container">
      <section className="wb-mission-strip" id="tour-missions" aria-label="Missions">
        {cards.map((card) => {
          const done = card.assertions.filter((a) => a.ok || latched.has(a.key)).length;
          const total = card.assertions.length;
          const verified = done === total;
          const isOpen = openId === card.id;
          return (
            <button
              key={card.id}
              type="button"
              aria-expanded={isOpen}
              className={`wb-mission-card ${verified ? 'is-done' : ''} ${isOpen ? 'is-open' : ''}`.trim()}
              onClick={() => setOpenId(isOpen ? null : card.id)}
            >
              <div className="wb-mission-card-head">
                <span className="wb-mission-card-name">{card.name}</span>
                <span className="wb-mission-card-status">
                  <StatusBadge tone={verified ? 'allowed' : 'neutral'} size="sm" mono={!verified}>
                    {verified ? 'Verified' : `${done}/${total}`}
                  </StatusBadge>
                  <ChevronDown
                    size={14}
                    className={`wb-mission-chevron ${isOpen ? 'is-open' : ''}`}
                    aria-hidden="true"
                  />
                </span>
              </div>
              <span className="wb-mission-bars" aria-hidden="true">
                {card.assertions.map((a) => (
                  <span key={a.key} className={a.ok || latched.has(a.key) ? 'is-on' : ''} />
                ))}
              </span>
            </button>
          );
        })}
        {open && (
          <div className="wb-mission-detail" role="region" aria-label={open.name}>
            <div className="wb-mission-detail-head">
              <strong className="wb-mission-detail-title">
                {open.name}: {open.goal}
              </strong>
              <StatusBadge tone={open.assertions.every((a) => a.ok || latched.has(a.key)) ? 'allowed' : 'neutral'} size="sm" mono>
                {open.assertions.filter((a) => a.ok || latched.has(a.key)).length}/{open.assertions.length} complete
              </StatusBadge>
            </div>
            <ul className="wb-mission-step-list">
              {open.assertions.map((a) => {
                const ok = a.ok || latched.has(a.key);
                return (
                  <li key={a.key} className={`wb-mission-step-item ${ok ? 'is-done' : ''}`}>
                    <span className={`wb-mission-step-dot ${ok ? 'is-done' : ''}`} aria-hidden="true">
                      {ok ? <Check size={12} /> : null}
                    </span>
                    <span className="wb-mission-step-text">
                      <span className="wb-mission-step-label">{a.label}</span>
                      <span className="wb-mission-step-meta">{a.where}</span>
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </section>
    </div>
  );
};
