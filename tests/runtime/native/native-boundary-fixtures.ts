import { createServer } from 'node:net';
import type { SessionSnapshot } from '../../../runtime/src/workflow-api/index.js';

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No local test port available');
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}
export function snapshotFor(
  nativeAgentId: string,
  readOnly = true,
  sessionId = 'session-1',
  workspaceRoot = '/workspace',
): SessionSnapshot {
  return {
    ownerKey: 'worker',
    documentsDirectory: '/runtime/documents',
    planning: [],
    decisions: [],
    session: {
      id: sessionId,
      teamId: 'team-1',
      teamInstanceId: 'instance-1',
      workspaceRoot,
      createdAt: '2026-01-01T00:00:00Z',
    },
    definition: {
      id: 'team-1',
      name: 'Team',
      leaderKey: 'worker',
      routing: {
        design: 'leader',
        'plan.prefill': 'leader',
        'plan.finalize': 'leader',
        'task.execute': 'leader',
      },
      members: [],
      resources: [],
      reviewPolicy: { mode: 'self', reviewerKeys: [], required: false },
    },
    members: [
      {
        member: {
          key: 'worker',
          name: 'Worker',
          lifetime: 'persistent',
          modelAlias: 'smart',
          readOnly,
          roles: ['member'],
          workTypes: ['design', 'plan.prefill', 'plan.finalize', 'task.execute'],
          rules: [],
          skills: [],
        },
        binding: {
          sessionId,
          teamId: 'team-1',
          memberKey: 'worker',
          nativeAgentId,
          workspaceRoot,
          state: 'bound',
        },
        nativeStatus: 'running',
      },
    ],
    passes: [],
    tasks: [],
    steps: [],
    assignments: [],
    reports: [],
    reviews: [],
    approvals: [],
    blockers: [],
  };
}
