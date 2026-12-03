import { useEffect, useState } from 'react';
import { Linking, Text, View } from 'react-native';
import {
  useRpc,
  useTabState,
  type PluginAgentPanelProps,
  type PluginClientContext,
} from '@getpaseo/plugin/client';
import { Markdown, ScrollView } from '@getpaseo/plugin/client/ui';
import type { z } from 'zod';
import {
  WorkflowDocumentRequestSchema,
  workflowDocumentRpc,
  type WorkflowDocumentResultSchema,
} from '../../shared/workflow';
import { Action, type Theme } from '../components/PanelChrome';

export const WORKFLOW_DOCUMENT_PANEL_ID = 'workflow-document';

const selectionSchema = WorkflowDocumentRequestSchema.required({ leaderAgentId: true });
type Selection = z.infer<typeof selectionSchema>;
type DocumentResult = z.infer<typeof WorkflowDocumentResultSchema>;

export const workflowDocumentTitles = {
  goal: 'Goal',
  design: 'Design',
  plan: 'Plan',
  tasks: 'Tasks',
} as const;

const pendingSelections = new Map<string, Selection>();

function selectionKey(hostId: string, workspaceId: string, leaderAgentId: string): string {
  return JSON.stringify([hostId, workspaceId, leaderAgentId]);
}

export function openWorkflowDocument(
  client: Pick<PluginClientContext, 'openPanel'>,
  hostId: string,
  workspaceId: string,
  selection: Selection,
): void {
  const { leaderAgentId: agentId } = selection;
  const key = selectionKey(hostId, workspaceId, agentId);
  pendingSelections.set(key, selection);
  try {
    client.openPanel(WORKFLOW_DOCUMENT_PANEL_ID, { workspaceId, agentId, location: 'workspace' });
  } catch (error) {
    pendingSelections.delete(key);
    throw error;
  }
}

export function clearPendingWorkflowDocuments(): void {
  pendingSelections.clear();
}

function WorkflowMarkdown({ selection, theme }: { selection: Selection; theme: Theme }) {
  const read = useRpc(workflowDocumentRpc);
  const [result, setResult] = useState<DocumentResult>();
  const [linkFailed, setLinkFailed] = useState(false);
  const { sessionId, leaderAgentId, planId, passId, document, tasksScopeId } = selection;

  useEffect(() => {
    let active = true;
    void read({ sessionId, leaderAgentId, planId, passId, document, tasksScopeId }).then(
      (value) => {
        if (active) setResult(value);
      },
      () => {
        if (active) setResult({ kind: 'unavailable' });
      },
    );
    return () => {
      active = false;
    };
  }, [read, sessionId, leaderAgentId, planId, passId, document, tasksScopeId]);

  if (result?.kind === 'local') return <Markdown>{result.markdown}</Markdown>;
  if (result?.kind === 'published') {
    return (
      <>
        {(result.parts ?? [result.url]).map((url, index) => (
          <Action
            key={url}
            theme={theme}
            title={`Open published ${workflowDocumentTitles[document]}${result.parts ? ` · Part ${index + 1}` : ''}`}
            onPress={() => {
              setLinkFailed(false);
              void Linking.openURL(url).catch(() => setLinkFailed(true));
            }}
          />
        ))}
        {linkFailed && (
          <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>
            Could not open the published document.
          </Text>
        )}
      </>
    );
  }
  return (
    <Text accessibilityLiveRegion="polite" style={{ color: theme.colors.foregroundMuted }}>
      {result ? 'Document is unavailable.' : 'Loading document…'}
    </Text>
  );
}

export function WorkflowDocument({
  host,
  workspaceId,
  params,
  theme,
  revision,
  tab,
}: PluginAgentPanelProps) {
  const key = selectionKey(host.id, workspaceId, params.agentId);
  const [persisted, setPersisted] = useTabState(tab, selectionSchema.nullable(), null);
  const selection = pendingSelections.get(key) ?? persisted;

  useEffect(() => {
    const pending = pendingSelections.get(key);
    if (!pending) return;
    pendingSelections.delete(key);
    setPersisted(pending);
  }, [key, revision, setPersisted]);

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: 16, gap: 8 }}
      testID="ltcook-workflow-document"
    >
      {selection?.leaderAgentId === params.agentId ? (
        <View style={{ gap: 10 }}>
          <Text
            accessibilityRole="header"
            style={{ color: theme.colors.foreground, fontWeight: '600', fontSize: 18 }}
          >
            {workflowDocumentTitles[selection.document]}
          </Text>
          <WorkflowMarkdown
            key={JSON.stringify([key, revision, selection])}
            selection={selection}
            theme={theme}
          />
        </View>
      ) : (
        <Text style={{ color: theme.colors.foregroundMuted }}>Open a document from Tasks.</Text>
      )}
    </ScrollView>
  );
}
