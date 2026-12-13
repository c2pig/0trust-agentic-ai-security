import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { GatewaySessionState, TelemetryEvent } from '../src/contracts/agenticAiContract.ts';
import { GUIDED_MISSIONS, currentStep, missionVerified, newlyDone } from '../src/guided/guidedMissions.ts';

function baseState(): GatewaySessionState {
  return {
    sessionId: 's',
    policies: {
      blockPersonalPat: false,
      promptInjectionShield: false,
      toolSchemaPinning: false,
      dlpCanaryGuard: true,
      autoLoopBreaker: false
    },
    killSwitch: {
      frozenTools: { get_order_status: false, summarize_ticket: false, draft_reply: false, export_customers: false },
      revokedUsers: { 'sarah.chen': false, 'devon.park': false },
      globalQuarantine: false
    },
    events: [],
    missionAudit: {
      m1: { patBlocked401: false, oboAllowed200: false, passed: false },
      m2: { attackBlocked403: false, cleanTicketAllowed200: false, passed: false },
      m3: { sarahExploitBlocked: false, devonOrderAllowed200: false, blastRadiusViolation: false, passed: false },
      m4: { loopBreakerEnabled: false, globalQuarantineArmed: false, canaryOrLoopHalted: false, passed: false }
    },
    updatedAt: new Date(0).toISOString()
  } as GatewaySessionState;
}

function event(actionId: string, userId: string, decision: 'ALLOWED' | 'BLOCKED'): TelemetryEvent {
  return { actionId, userId, decision } as unknown as TelemetryEvent;
}

test('there are four missions with unique step ids and no short M-numbers in visitor copy', () => {
  assert.equal(GUIDED_MISSIONS.length, 4);
  const ids = GUIDED_MISSIONS.flatMap((m) => m.steps.map((s) => s.id));
  assert.equal(new Set(ids).size, ids.length);
  const copy = GUIDED_MISSIONS.flatMap((m) => [m.name, m.title, m.goal, m.lesson, ...m.steps.flatMap((s) => [s.label, s.where, s.actionLabel])]);
  for (const text of copy) assert.doesNotMatch(text, /\bM[1-4]\b/);
});

test('a fresh gateway satisfies no step, so every mission starts clean', () => {
  const state = baseState();
  for (const mission of GUIDED_MISSIONS) {
    assert.deepEqual(newlyDone(mission, state, new Set()), []);
    assert.equal(currentStep(mission, new Set())?.id, mission.steps[0].id);
  }
});

test('steps complete in order and the mission latches once verified', () => {
  const mission = GUIDED_MISSIONS[0];
  const done = new Set<string>();
  const state = baseState();

  // The attack was blocked before the policy was on: the later step must not complete early.
  state.events = [event('query_orders_pat', 'sarah.chen', 'BLOCKED')];
  assert.deepEqual(newlyDone(mission, state, done), []);

  state.policies.blockPersonalPat = true;
  assert.deepEqual(newlyDone(mission, state, done), ['tokens-policy', 'tokens-pat']);
  for (const id of newlyDone(mission, state, done)) done.add(id);

  state.events = [...state.events, event('check_order_obo', 'sarah.chen', 'ALLOWED')];
  for (const id of newlyDone(mission, state, done)) done.add(id);
  assert.equal(missionVerified(mission, done), true);

  // Resetting the gateway later does not undo an earned mission.
  const reset = baseState();
  assert.deepEqual(newlyDone(mission, reset, done), []);
  assert.equal(missionVerified(mission, done), true);
});

test('the blast-radius and runaway-agent missions read the kill switch', () => {
  const blast = GUIDED_MISSIONS[2];
  const state = baseState();
  state.killSwitch.frozenTools.export_customers = true;
  state.events = [event('abuse_export_customers', 'sarah.chen', 'BLOCKED')];
  state.killSwitch.revokedUsers['sarah.chen'] = true;
  state.events = [...state.events, event('check_order_obo', 'devon.park', 'ALLOWED')];
  assert.equal(newlyDone(blast, state, new Set()).length, 4);

  const loop = GUIDED_MISSIONS[3];
  const s2 = baseState();
  s2.policies.autoLoopBreaker = true;
  s2.events = [event('fleet_canary_loop', 'sarah.chen', 'BLOCKED')];
  s2.killSwitch.globalQuarantine = true;
  assert.equal(newlyDone(loop, s2, new Set()).length, 3);
});

test('every step names who, their role and a working control to open in Self-drive', () => {
  for (const step of GUIDED_MISSIONS.flatMap((m) => m.steps)) {
    assert.ok(step.who.length > 0 && step.role.length > 0, step.id);
    assert.ok(step.locate.focusIds.length > 0, step.id);
    for (const id of step.locate.focusIds) assert.match(id, /^(policy|scenario|kill-tool|kill-user|kill-global)(:|$)/, step.id);
    if (step.locate.pane === 'control-plane') assert.ok(['policies', 'kill-switch'].includes(step.locate.tab), step.id);
  }
  const sarahStep = GUIDED_MISSIONS[0].steps[1];
  assert.equal(sarahStep.who, 'Sarah Chen');
  assert.equal(sarahStep.role, 'Customer Operations · Senior Support Specialist');
});
