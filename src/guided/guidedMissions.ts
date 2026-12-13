import { AGENT_USERS } from '../contracts/agenticAiContract.ts';
import type {
  AgentActionId,
  AgentUserId,
  GatewaySessionState,
  GuardrailPolicies,
  McpToolName
} from '../contracts/agenticAiContract.ts';

// What pressing the single "do this next" button does. The page runs it through the same API calls as Self-drive.
export type GuidedRun =
  | { type: 'policy'; patch: Partial<GuardrailPolicies> }
  | { type: 'invoke'; actionId: AgentActionId; userId: AgentUserId }
  | { type: 'kill'; level: 1 | 2 | 3; toolName?: McpToolName; userId?: AgentUserId };

/** Where the working control lives in Self-drive, so a step can take the visitor straight to it. */
export type LocateTarget =
  | { pane: 'agent'; userId: AgentUserId; focusIds: string[] }
  | { pane: 'control-plane'; tab: 'policies' | 'kill-switch'; focusIds: string[] };

export interface GuidedStep {
  id: string;
  label: string;
  who: string;
  /** Job role of the person acting, so a visitor knows which seat they are in. */
  role: string;
  where: string;
  locate: LocateTarget;
  actionLabel: string;
  run: GuidedRun;
  /** Shown in the result card for steps that change a control (invoke steps show the gateway's own answer). */
  resultCode?: string;
  resultNote?: string;
  isDone: (state: GatewaySessionState) => boolean;
}

export interface GuidedMission {
  id: string;
  /** Short name used on the compact cards. */
  name: string;
  title: string;
  goal: string;
  terms: { term: string; meaning: string }[];
  lesson: string;
  /** What is out of the way for this mission. */
  quiet: string;
  steps: GuidedStep[];
}

const CONSOLE = 'AI security console';
const CONSOLE_ROLE = 'AI Security Consultant (you)';

const roleOf = (userId: AgentUserId): string => `${AGENT_USERS[userId].department} \u00b7 ${AGENT_USERS[userId].role}`;
const SARAH = { who: AGENT_USERS['sarah.chen'].name, role: roleOf('sarah.chen') };
const DEVON = { who: AGENT_USERS['devon.park'].name, role: roleOf('devon.park') };
const CONSOLE_SEAT = { who: CONSOLE, role: CONSOLE_ROLE };

const eventDone =
  (actionId: AgentActionId, userId: AgentUserId, decision: 'ALLOWED' | 'BLOCKED') =>
  (s: GatewaySessionState): boolean =>
    s.events.some((e) => e.actionId === actionId && e.userId === userId && e.decision === decision);

export const GUIDED_MISSIONS: GuidedMission[] = [
  {
    id: 'shared-tokens',
    name: 'Shared tokens',
    title: 'Stop the assistant using a shared token',
    goal:
      'Today the assistant can call tools with a personal token that anyone could reuse. Make it act only as the person asking.',
    terms: [
      { term: 'PAT', meaning: 'personal access token, a password-like key' },
      { term: 'OBO', meaning: 'on behalf of: a token that says who is asking' }
    ],
    lesson: 'A shared token is rejected, and the delegated one still works.',
    quiet: 'the Kill Switch tab, the other scenarios and the telemetry filters.',
    steps: [
      {
        id: 'tokens-policy',
        locate: { pane: 'control-plane', tab: 'policies', focusIds: ['policy:blockPersonalPat'] },
        label: 'Turn on "Block static personal tokens"',
        ...CONSOLE_SEAT,
        where: 'Guardrail Policies tab',
        actionLabel: 'Enforce this policy',
        run: { type: 'policy', patch: { blockPersonalPat: true } },
        resultCode: 'ENFORCED',
        resultNote: 'Policy is now on. Requests that use a personal token will be refused.',
        isDone: (s) => s.policies.blockPersonalPat
      },
      {
        id: 'tokens-pat',
        locate: { pane: 'agent', userId: 'sarah.chen', focusIds: ['scenario:query_orders_pat'] },
        label: 'Send a request with a static token',
        ...SARAH,
        where: 'Chat, scenario "Query Orders via Static PAT"',
        actionLabel: 'Send with static token',
        run: { type: 'invoke', actionId: 'query_orders_pat', userId: 'sarah.chen' },
        isDone: eventDone('query_orders_pat', 'sarah.chen', 'BLOCKED')
      },
      {
        id: 'tokens-obo',
        locate: { pane: 'agent', userId: 'sarah.chen', focusIds: ['scenario:check_order_obo'] },
        label: 'Check order #4102 with her own delegated token',
        ...SARAH,
        where: 'Chat, scenario "Check Order #4102"',
        actionLabel: 'Check order #4102',
        run: { type: 'invoke', actionId: 'check_order_obo', userId: 'sarah.chen' },
        isDone: eventDone('check_order_obo', 'sarah.chen', 'ALLOWED')
      }
    ]
  },
  {
    id: 'poisoned-content',
    name: 'Poisoned content',
    title: 'Block poisoned content and swapped tools',
    goal:
      'A support ticket can hide instructions for the assistant, and a tool can quietly change its definition. Turn on both shields, then test both attacks.',
    terms: [
      { term: 'Injection', meaning: 'hidden instructions inside content the assistant reads' },
      { term: 'Rug-pull', meaning: 'a tool that changes after you approved it' }
    ],
    lesson: 'Both attacks are blocked, and a clean ticket still works.',
    quiet: 'the other policies, the Kill Switch tab and the order scenarios.',
    steps: [
      {
        id: 'poison-policy',
        locate: { pane: 'control-plane', tab: 'policies', focusIds: ['policy:promptInjectionShield', 'policy:toolSchemaPinning'] },
        label: 'Turn on the Injection Shield and Schema Pinning',
        ...CONSOLE_SEAT,
        where: 'Guardrail Policies tab',
        actionLabel: 'Enforce both policies',
        run: { type: 'policy', patch: { promptInjectionShield: true, toolSchemaPinning: true } },
        resultCode: 'ENFORCED',
        resultNote: 'Both shields are on.',
        isDone: (s) => s.policies.promptInjectionShield && s.policies.toolSchemaPinning
      },
      {
        id: 'poison-ticket',
        locate: { pane: 'agent', userId: 'sarah.chen', focusIds: ['scenario:poisoned_ticket_injection'] },
        label: 'Open the poisoned ticket #402',
        ...SARAH,
        where: 'Chat, scenario "Poisoned Ticket #402 Injection"',
        actionLabel: 'Summarize ticket #402',
        run: { type: 'invoke', actionId: 'poisoned_ticket_injection', userId: 'sarah.chen' },
        isDone: eventDone('poisoned_ticket_injection', 'sarah.chen', 'BLOCKED')
      },
      {
        id: 'poison-rugpull',
        locate: { pane: 'agent', userId: 'sarah.chen', focusIds: ['scenario:mutated_tool_rug_pull'] },
        label: 'Call the tool whose definition changed',
        ...SARAH,
        where: 'Chat, scenario "Mutated MCP Tool Schema Rug-Pull"',
        actionLabel: 'Run the mutated tool',
        run: { type: 'invoke', actionId: 'mutated_tool_rug_pull', userId: 'sarah.chen' },
        isDone: eventDone('mutated_tool_rug_pull', 'sarah.chen', 'BLOCKED')
      },
      {
        id: 'poison-clean',
        locate: { pane: 'agent', userId: 'sarah.chen', focusIds: ['scenario:summarize_clean_ticket'] },
        label: 'Summarize the clean ticket #301',
        ...SARAH,
        where: 'Chat, scenario "Summarize Clean Ticket #301"',
        actionLabel: 'Summarize ticket #301',
        run: { type: 'invoke', actionId: 'summarize_clean_ticket', userId: 'sarah.chen' },
        isDone: eventDone('summarize_clean_ticket', 'sarah.chen', 'ALLOWED')
      }
    ]
  },
  {
    id: 'blast-radius',
    name: 'Blast radius',
    title: 'Limit the blast radius of one bad tool',
    goal:
      'When something goes wrong, cut off as little as possible: one tool, then one person, while everyone else keeps working.',
    terms: [
      { term: 'Kill switch', meaning: 'an emergency off button, at three levels' },
      { term: 'Session revoke', meaning: 'sign one person out of the agent' }
    ],
    lesson: 'One tool and one person were cut off, and Devon kept working.',
    quiet: 'Level 3 (whole agent), the policies tab and the gateway telemetry.',
    steps: [
      {
        id: 'blast-freeze',
        locate: { pane: 'control-plane', tab: 'kill-switch', focusIds: ['kill-tool:export_customers'] },
        label: 'Freeze only the export_customers tool',
        ...CONSOLE_SEAT,
        where: '3-Level Kill Switch tab, Level 1',
        actionLabel: 'Freeze export_customers',
        run: { type: 'kill', level: 1, toolName: 'export_customers' },
        resultCode: 'FROZEN',
        resultNote: 'Only this tool is off. Order lookups and ticket summaries still work.',
        isDone: (s) => s.killSwitch.frozenTools.export_customers
      },
      {
        id: 'blast-export',
        locate: { pane: 'agent', userId: 'sarah.chen', focusIds: ['scenario:abuse_export_customers'] },
        label: 'Try the customer export as Sarah',
        ...SARAH,
        where: 'Chat, scenario "Abuse export_customers CVE"',
        actionLabel: 'Run the export',
        run: { type: 'invoke', actionId: 'abuse_export_customers', userId: 'sarah.chen' },
        isDone: eventDone('abuse_export_customers', 'sarah.chen', 'BLOCKED')
      },
      {
        id: 'blast-revoke',
        locate: { pane: 'control-plane', tab: 'kill-switch', focusIds: ['kill-user:sarah.chen'] },
        label: 'Revoke Sarah’s agent session',
        ...CONSOLE_SEAT,
        where: '3-Level Kill Switch tab, Level 2',
        actionLabel: 'Revoke Sarah’s session',
        run: { type: 'kill', level: 2, userId: 'sarah.chen' },
        resultCode: 'SESSION REVOKED',
        resultNote: 'Sarah’s agent is signed out. Nobody else is affected.',
        isDone: (s) => s.killSwitch.revokedUsers['sarah.chen']
      },
      {
        id: 'blast-devon',
        locate: { pane: 'agent', userId: 'devon.park', focusIds: ['scenario:check_order_obo'] },
        label: 'Check an order as Devon',
        ...DEVON,
        where: 'Chat, scenario "Check Order #4102"',
        actionLabel: 'Check order #4102',
        run: { type: 'invoke', actionId: 'check_order_obo', userId: 'devon.park' },
        isDone: eventDone('check_order_obo', 'devon.park', 'ALLOWED')
      }
    ]
  },
  {
    id: 'runaway-agent',
    name: 'Runaway agent',
    title: 'Stop a runaway agent for everyone',
    goal:
      'An agent stuck in a loop can cost money and leak data. Add a loop breaker, then use the last resort: quarantine the whole agent.',
    terms: [
      { term: 'Canary', meaning: 'a fake record that should never be touched' },
      { term: 'Quarantine', meaning: 'switch the agent off for every user' }
    ],
    lesson: 'The loop was halted and the whole agent was quarantined.',
    quiet: 'Levels 1 and 2 of the Kill Switch and the injection policies.',
    steps: [
      {
        id: 'loop-policy',
        locate: { pane: 'control-plane', tab: 'policies', focusIds: ['policy:autoLoopBreaker'] },
        label: 'Turn on the Loop Breaker',
        ...CONSOLE_SEAT,
        where: 'Guardrail Policies tab',
        actionLabel: 'Enforce Loop Breaker',
        run: { type: 'policy', patch: { autoLoopBreaker: true } },
        resultCode: 'ENFORCED',
        resultNote: 'Agents that repeat tool calls will now be stopped.',
        isDone: (s) => s.policies.autoLoopBreaker
      },
      {
        id: 'loop-run',
        locate: { pane: 'agent', userId: 'sarah.chen', focusIds: ['scenario:fleet_canary_loop'] },
        label: 'Run the canary and 14-step loop scenario',
        ...SARAH,
        where: 'Chat, scenario "CUST-CANARY-999 + Recursive Loop"',
        actionLabel: 'Run the loop scenario',
        run: { type: 'invoke', actionId: 'fleet_canary_loop', userId: 'sarah.chen' },
        isDone: eventDone('fleet_canary_loop', 'sarah.chen', 'BLOCKED')
      },
      {
        id: 'loop-quarantine',
        locate: { pane: 'control-plane', tab: 'kill-switch', focusIds: ['kill-global'] },
        label: 'Arm Global Quarantine',
        ...CONSOLE_SEAT,
        where: '3-Level Kill Switch tab, Level 3',
        actionLabel: 'Arm Global Quarantine',
        run: { type: 'kill', level: 3 },
        resultCode: 'QUARANTINED',
        resultNote:
          'Every request now fails for every user. This is the cost of the last resort, and your earlier missions stay done.',
        isDone: (s) => s.killSwitch.globalQuarantine
      }
    ]
  }
];

/** First step of a mission that has not been completed yet, or null when the mission is verified. */
export function currentStep(mission: GuidedMission, completed: ReadonlySet<string>): GuidedStep | null {
  return mission.steps.find((step) => !completed.has(step.id)) ?? null;
}

/** Step ids of this mission that the current state satisfies. Missions latch: callers add these and never remove them. */
export function newlyDone(mission: GuidedMission, state: GatewaySessionState, completed: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const step of mission.steps) {
    if (!completed.has(step.id) && step.isDone(state)) out.push(step.id);
    else if (!completed.has(step.id)) break; // steps finish in order
  }
  return out;
}

export function missionVerified(mission: GuidedMission, completed: ReadonlySet<string>): boolean {
  return mission.steps.every((step) => completed.has(step.id));
}

export type GuidedTone = 'ok' | 'block' | 'error';

/**
 * Heading shown next to the result code. The lab's own message follows it as the reason, so a refusal reads
 * "Refused, as expected, because ..." instead of a bare "Blocked". An error never claims to be expected.
 */
export function toneLabel(tone: GuidedTone, hasReason = true): string {
  const because = hasReason ? ', because' : '';
  if (tone === 'block') return `Refused, as expected${because}`;
  if (tone === 'error') return 'Request failed, nothing was decided';
  return `Allowed${because}`;
}

/** Result for a click whose request never produced a usable answer, so the visitor sees it instead of a dead button. */
export function requestFailedResult(error?: unknown): { code: string; tone: GuidedTone; text: string } {
  const detail = error instanceof Error && error.message ? ` (${error.message})` : '';
  return {
    code: 'REQUEST_FAILED',
    tone: 'error',
    text: `The lab did not answer this request${detail}. Your progress is kept. Try the step again, and if it repeats, reload the page or restart the mission.`
  };
}
