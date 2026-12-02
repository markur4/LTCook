import { useState } from 'react';
import { Linking, Text, View } from 'react-native';
import type { PluginClientContext } from '@getpaseo/plugin/client';
import type { WorkflowSnapshot } from '../../shared/workflow';
import { Action, Card, Label, type Theme } from '../components/PanelChrome';
import { openWorkflowDocument, workflowDocumentTitles } from './WorkflowDocument';

const modeLabels = {
  preparation: 'Pass-Preparation',
  execution: 'Execution',
  complete: 'Execution finished',
} satisfies Record<WorkflowSnapshot['mode'], string>;

const phaseLabels = {
  design: 'Design',
  planning: 'Planning',
  implementation: 'Implementation',
  verification: 'Verification',
  review: 'Review',
  integration: 'Integration',
  cleanup: 'Cleanup',
  complete: 'Complete',
  blocked: 'Blocked',
  abandoned: 'Abandoned',
} satisfies Record<WorkflowSnapshot['phase'], string>;

const documentKinds = ['design', 'plan', 'tasks'] as const;

export function WorkflowStatus({
  workflow,
  theme,
  client,
  hostId,
  workspaceId,
  sessionId,
  leaderAgentId,
}: {
  workflow: WorkflowSnapshot;
  theme: Theme;
  client: Pick<PluginClientContext, 'openPanel'>;
  hostId: string;
  workspaceId: string;
  sessionId: string;
  leaderAgentId: string;
}) {
  const [failedTarget, setFailedTarget] = useState<string>();
  const { pass, progress, documents, pullRequest } = workflow;
  const unavailable = documentKinds
    .filter((document) => documents[document].kind === 'unavailable')
    .map((document) => workflowDocumentTitles[document]);
  const unavailableLabels = pullRequest ? unavailable : [...unavailable, 'Pull Request'];

  function openLink(url: string, title: string) {
    setFailedTarget(undefined);
    void Linking.openURL(url).catch(() => setFailedTarget(title));
  }

  function openDocument(document: (typeof documentKinds)[number]) {
    const reference = documents[document];
    const title = workflowDocumentTitles[document];
    if (reference.kind === 'published') {
      openLink(reference.url, title);
    } else if (reference.kind === 'local') {
      setFailedTarget(undefined);
      try {
        openWorkflowDocument(client, hostId, workspaceId, {
          sessionId,
          leaderAgentId,
          planId: workflow.planId,
          passId: pass?.id,
          document,
          tasksScopeId: document === 'tasks' ? workflow.tasksScopeId : undefined,
        });
      } catch {
        setFailedTarget(title);
      }
    }
  }

  return (
    <View testID="ltcook-workflow">
      <Card theme={theme}>
        <Label theme={theme} heading>
          {modeLabels[workflow.mode]} · {phaseLabels[workflow.phase]}
        </Label>
        {workflow.approvalPending && <Label theme={theme}>Plan approval pending</Label>}
        {pass && (
          <Label theme={theme}>
            Pass {pass.index} of {pass.total} · {pass.title}
          </Label>
        )}
        {progress.total > 0 && (
          <Label theme={theme} muted>
            {progress.completed} of {progress.total} Tasks completed
          </Label>
        )}
        {workflow.blockers.map((blocker) => (
          <Text key={blocker} style={{ color: theme.colors.statusDanger }}>
            {blocker}
          </Text>
        ))}
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {documentKinds.map((document) => (
            <Action
              key={document}
              theme={theme}
              title={workflowDocumentTitles[document]}
              disabled={documents[document].kind === 'unavailable'}
              onPress={() => openDocument(document)}
            />
          ))}
          <Action
            theme={theme}
            title="Pull Request"
            disabled={!pullRequest}
            onPress={() => {
              if (pullRequest) openLink(pullRequest, 'Pull Request');
            }}
          />
        </View>
        {unavailableLabels.length > 0 && (
          <Label theme={theme} muted>
            Unavailable · {unavailableLabels.join(', ')}
          </Label>
        )}
        {failedTarget && (
          <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>
            Could not open {failedTarget}.
          </Text>
        )}
      </Card>
    </View>
  );
}
