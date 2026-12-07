export const modeIdPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export const noMode = 'no-mode';

export const stockModes = {
  design: 'ltcook-design',
  plan: 'ltcook-plan',
  goal: 'ltcook-goal',
} as const;

export function canonicalModeId(mode: string): string {
  switch (mode) {
    case 'chat':
      return noMode;
    case 'design':
    case 'plan':
    case 'goal':
      return stockModes[mode];
    default:
      return mode;
  }
}

export function modeDocument(mode: string): 'design' | 'plan' | 'goal' | undefined {
  switch (mode) {
    case stockModes.design:
      return 'design';
    case stockModes.plan:
      return 'plan';
    case stockModes.goal:
      return 'goal';
  }
}
