import { driver, type DriveStep } from 'driver.js';
import 'driver.js/dist/driver.css';

export type LabMode = 'guided' | 'self-drive';

const SEEN_KEY = 'agentic-ai.tour.seen';

export function hasSeenTour(): boolean {
  try {
    return window.localStorage.getItem(SEEN_KEY) === '1';
  } catch {
    return false;
  }
}

function markTourSeen(): void {
  try {
    window.localStorage.setItem(SEEN_KEY, '1');
  } catch {
    // Private mode: the tour simply shows again next visit.
  }
}

function stepsFor(mode: LabMode): DriveStep[] {
  const shared: DriveStep[] = [
    {
      element: '#tour-mode-switch',
      popover: {
        title: 'Guided or Self-drive',
        description:
          'Guided walks you through four missions, one step at a time. Self-drive opens the full console with every control. You can switch at any time and your progress is kept.'
      }
    }
  ];
  const tail: DriveStep[] = [
    {
      element: '.xray-drawer',
      popover: {
        title: 'X-Ray telemetry',
        description: 'Open this drawer at any time to inspect the live HTTP spans behind every action.'
      }
    },
    {
      element: '#tour-lab-controls',
      popover: {
        title: 'Lab controls',
        description: 'Use Lab Tour to replay this orientation. In Self-drive, Reset Session clears the gateway back to its starting state.'
      }
    }
  ];
  const intro: DriveStep = {
    popover: {
      title: 'Lab orientation: AI with guardrails',
      description:
        'You are a security consultant for FinCore. You will see how an AI agent is contained with identity, content and kill-switch controls.'
    }
  };
  if (mode === 'guided') {
    return [
      intro,
      ...shared,
      {
        element: '#tour-path',
        popover: {
          title: 'Your path',
          description: 'Four missions, then a recap. Each shows Done, Now or Next, and earlier missions stay done.'
        }
      },
      {
        element: '#tour-step',
        popover: {
          title: 'Do this next',
          description:
            'One step at a time. The chips say who you are and where the control lives. Press the button and the lab does it for you.'
        }
      },
      {
        element: '#tour-result',
        popover: {
          title: 'The result',
          description: 'What the gateway decided appears right under the button, with its status code.'
        }
      },
      ...tail
    ];
  }
  return [
    intro,
    ...shared,
    {
      element: '#tour-missions',
      popover: {
        title: 'Missions',
        description: 'Four compact cards. Click one to see its steps. Progress stays ticked once earned.'
      }
    },
    {
      element: '#tour-agent-pane',
      popover: {
        title: 'FinCore AI agent',
        description: 'Switch between Sarah and Devon and run good or attack scenarios from the chat.'
      }
    },
    {
      element: '#tour-control-plane',
      popover: {
        title: 'Security console',
        description: 'Watch gateway decisions, turn guardrail policies on and off, and use the three-level kill switch.'
      }
    },
    ...tail
  ];
}

/** Starts the orientation tour. Steps whose target is not on screen (for example the result before any action) are skipped. */
export function startLabTour(mode: LabMode): void {
  const steps = stepsFor(mode).filter((s) => !s.element || document.querySelector(String(s.element)));
  const tour = driver({
    showProgress: true,
    animate: true,
    allowClose: true,
    overlayOpacity: 0.5,
    steps,
    onDestroyed: markTourSeen
  });
  tour.drive();
}
