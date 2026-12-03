import type { TeamDefinition, TeamMember, TeamPackage } from '../team-api/index.js';

export const sessionOwnerKey = 'session-owner';

export type SessionWorkflow = Pick<
  TeamDefinition,
  'leaderKey' | 'members' | 'routing' | 'reviewPolicy'
> &
  Pick<TeamPackage, 'selectAssignee'>;

const sessionOwner: TeamMember = {
  key: sessionOwnerKey,
  name: 'Session owner',
  lifetime: 'persistent',
  modelAlias: 'smart',
  readOnly: false,
  roles: [],
  workTypes: ['design', 'plan.prefill', 'plan.finalize', 'task.execute'],
  rules: [],
  skills: [],
};

const standaloneWorkflow: SessionWorkflow = {
  leaderKey: sessionOwnerKey,
  members: [sessionOwner],
  routing: {
    design: sessionOwnerKey,
    'plan.prefill': sessionOwnerKey,
    'plan.finalize': sessionOwnerKey,
    'task.execute': sessionOwnerKey,
  },
  reviewPolicy: { mode: 'self', reviewerKeys: [], required: false },
};

export function sessionWorkflow(team: TeamPackage | undefined): SessionWorkflow {
  if (!team) return standaloneWorkflow;
  const { leaderKey, members, routing, reviewPolicy } = team.definition;
  return {
    leaderKey,
    members,
    routing,
    reviewPolicy,
    selectAssignee: team.selectAssignee?.bind(team),
  };
}
