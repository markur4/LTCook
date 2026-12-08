export type GuidanceScope = 'core' | 'team' | 'mode' | 'project' | 'user';
export type GuidanceKind = 'rule' | 'skill';

/** A package resource advertised for an admitted Mode turn. */
export interface ModeGuidanceSource {
  scope: 'mode';
  modeId: string;
  path: string;
  kind: GuidanceKind;
}
export interface UserWorkflowGuidanceSource {
  scope: 'user';
  stage: string;
  path: string;
  kind: 'rule';
}
export interface GuidanceResource {
  path: string;
  url: string;
  kind: GuidanceKind;
  required?: boolean;
  scope?: GuidanceScope;
}
export interface GuidanceInspection {
  resources: {
    name: string;
    path: string;
    scope: GuidanceScope;
    kind: GuidanceKind;
    applicable: boolean;
    loaded: boolean;
    explicitOnly?: boolean;
  }[];
  diagnostics: { source: string; reason: string; conflict?: boolean }[];
}

export const PASEO_EVAL_READ_ONLY_TOOLS = [
  'mcp__paseo__get_agent_status',
  'mcp__paseo__list_agents',
  'mcp__paseo__list_workspaces',
] as const;

export const PASEO_EVAL_WRAPPER_STATUS_TOOL = 'ltcook_eval_agent_status';

export type NativeInstructionManifest = {
  agentId: string;
  harness: 'managed' | 'ordinary-pi';
  memberKey?: string;
  phase: 'fresh' | 'resumed';
  stage: 'launch' | 'request';
  promptSha256: string;
  educationSha256?: string;
  tools: {
    name: string;
    description: string;
    schema: unknown;
    constrainedSampling?: unknown;
  }[];
  registeredTools: string[];
  skills: { name: string; scope: GuidanceScope; explicitOnly: boolean; sha256?: string }[];
  rules: { name: string; scope: GuidanceScope; sha256: string }[];
  model?: { provider: string; id: string; reasoning: string };
  permissions: { projectTrusted: boolean; managed: boolean; readOnly?: boolean };
};
