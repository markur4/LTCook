import { resolveModel } from '../runtime/src/models/aliases.js';
import { createWorkspaceMetadataGenerator } from '../runtime/src/services/workspace-metadata-inference.js';
import {
  boundedWorkspaceTitle,
  RenameProposalSchema,
} from '../runtime/src/services/workspace-metadata.js';
import {
  AGENT_TAB_TITLE_LIMIT,
  WORKSPACE_TITLE_LIMIT,
} from '../runtime/src/paseo-plugin/shared/workspace-service-policy.js';

const model = resolveModel('tiny', process.env);
if (
  model.provider !== 'anthropic' ||
  model.model !== 'claude-haiku-5-5' ||
  model.reasoning !== 'low'
)
  throw new Error(
    'This Agent Eval requires hosted Claude Haiku 5.5 at the configured @tiny low reasoning.',
  );

const started = performance.now();
const proposal = RenameProposalSchema.parse(
  await createWorkspaceMetadataGenerator().rename(
    {
      id: 'rename-fixture',
      workspaceId: 'fixture-workspace',
      agentId: 'fixture-agent',
      nameWorkspace: true,
      nameTab: true,
      projectName: 'LTCook',
      workspaceTitle: 'LTCook login issue',
      agentTitle: '',
      prompt: 'Fix the crash on login in the LTCook project.',
    },
    AbortSignal.timeout(60_000),
  ),
);
const workspaceTitle = proposal.workspaceTitle ?? '';
const agentTitle = proposal.agents[0]?.title ?? '';
const fitsLoginTask = (title: string, limit: number) =>
  title === boundedWorkspaceTitle(title, limit) && /(login|sign[ -]?in|auth)/i.test(title);
if (
  /ltcook/i.test(workspaceTitle) ||
  !fitsLoginTask(workspaceTitle, WORKSPACE_TITLE_LIMIT) ||
  !fitsLoginTask(agentTitle, AGENT_TAB_TITLE_LIMIT) ||
  proposal.agents.length !== 1 ||
  proposal.agents[0]?.id !== 'fixture-agent'
)
  throw new Error(
    `Expected complete titles within their limits that identify the login task. Proposal was ${JSON.stringify(proposal)}.`,
  );

console.log(
  JSON.stringify({
    model: model.model,
    reasoning: model.reasoning,
    workspaceTitle,
    agentTitle,
    elapsedMs: Math.round(performance.now() - started),
  }),
);
