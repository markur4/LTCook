import { useEffect, useRef, useState } from 'react';
import { Linking, Text, View } from 'react-native';
import {
  useRpc,
  useTabState,
  type PluginAgentPanelProps,
  type PluginClientContext,
} from '@getpaseo/plugin/client';
import { Markdown, ScrollView } from '@getpaseo/plugin/client/ui';
import { z } from 'zod';
import {
  WorkflowDocumentRequestSchema,
  workflowControlRpc,
  workflowDocumentRpc,
  workflowReviewRpc,
  type WorkflowControlCommand,
  type WorkflowDocumentResultSchema,
} from '../../shared/workflow';
import { Action, Label, type Theme } from '../components/PanelChrome';

export const WORKFLOW_DOCUMENT_PANEL_ID = 'workflow-document';

const documentSelection = WorkflowDocumentRequestSchema.required({ leaderAgentId: true });
const reviewSelection = z.object({
  kind: z.literal('review'),
  leaderAgentId: z.string().min(1),
  planId: z.string().min(1),
});
const selectionSchema = z.union([documentSelection, reviewSelection]);
type Selection = z.infer<typeof selectionSchema>;
type DocumentSelection = z.infer<typeof documentSelection>;
type ReviewSelection = z.infer<typeof reviewSelection>;
type Review = z.infer<typeof workflowReviewRpc.output>;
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

function openSelection(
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

export function openWorkflowDocument(
  client: Pick<PluginClientContext, 'openPanel'>,
  hostId: string,
  workspaceId: string,
  selection: DocumentSelection,
): void {
  openSelection(client, hostId, workspaceId, selection);
}

export function openWorkflowReview(
  client: Pick<PluginClientContext, 'openPanel'>,
  hostId: string,
  workspaceId: string,
  selection: Omit<ReviewSelection, 'kind'>,
): void {
  openSelection(client, hostId, workspaceId, { ...selection, kind: 'review' });
}

export function clearPendingWorkflowDocuments(): void {
  pendingSelections.clear();
}

function WorkflowMarkdown({ selection, theme }: { selection: DocumentSelection; theme: Theme }) {
  const read = useRpc(workflowDocumentRpc);
  const [result, setResult] = useState<DocumentResult>();
  const [linkFailed, setLinkFailed] = useState(false);
  const { sessionId, leaderAgentId, planId, goalId, passId, document, tasksScopeId } = selection;

  useEffect(() => {
    let active = true;
    void read({ sessionId, leaderAgentId, planId, goalId, passId, document, tasksScopeId }).then(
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
  }, [read, sessionId, leaderAgentId, planId, goalId, passId, document, tasksScopeId]);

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

function WorkflowReview({ selection, theme }: { selection: ReviewSelection; theme: Theme }) {
  const request = useRpc(workflowReviewRpc);
  const control = useRpc(workflowControlRpc);
  const [attempt, setAttempt] = useState(0);
  const [review, setReview] = useState<Review>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [refreshRequired, setRefreshRequired] = useState(false);
  const [confirmation, setConfirmation] = useState<string>();
  const inFlight = useRef(false);
  const { leaderAgentId: agentId, planId } = selection;

  useEffect(() => {
    let active = true;
    void request({ agentId, planId }).then(
      (value) => {
        if (active && value.planId === planId) setReview(value);
      },
      (failure: unknown) => {
        if (active)
          setError(failure instanceof Error ? failure.message : 'Could not load the Plan review.');
      },
    );
    return () => {
      active = false;
    };
  }, [agentId, attempt, planId, request]);

  function refresh() {
    setReview(undefined);
    setError(undefined);
    setRefreshRequired(false);
    setConfirmation(undefined);
    setAttempt((value) => value + 1);
  }

  async function submit(action: 'approve' | 'reject' | 'approve-and-start' | 'start') {
    if (!review || refreshRequired || inFlight.current) return;
    const goal = review.goal;
    if ((action === 'approve-and-start' || action === 'start') && !goal) return;
    const displayed = {
      planId,
      presentationId: review.presentationId,
      revision: review.revision,
    };
    let command: WorkflowControlCommand;
    if (action === 'start' && goal) {
      command = {
        ...displayed,
        type: 'goal.start',
        goalId: goal.id,
        expectedVersion: goal.version,
        goalRevision: goal.revision,
      };
    } else if (action === 'reject') {
      command = { ...displayed, type: 'planning.reject' };
    } else {
      command = {
        ...displayed,
        type: 'planning.approve',
        ...(action === 'approve-and-start' &&
          goal && {
            goal: { goalId: goal.id, expectedVersion: goal.version, revision: goal.revision },
          }),
      };
    }
    inFlight.current = true;
    setBusy(true);
    try {
      await control({ agentId, command });
      setConfirmation(
        action === 'reject'
          ? 'Plan rejected.'
          : action === 'approve'
            ? 'Plan approved.'
            : 'Goal started.',
      );
    } catch (failure) {
      setError(
        failure instanceof Error ? failure.message : 'Could not confirm the workflow change.',
      );
    } finally {
      inFlight.current = false;
      setBusy(false);
      setRefreshRequired(true);
    }
  }

  const blockers = review?.blockingDecisions ?? [];
  const awaiting = review?.stage === 'awaiting-approval';
  const actionsDisabled = refreshRequired || busy;
  return (
    <View testID="ltcook-workflow-review" style={{ gap: 12 }}>
      <Label theme={theme} heading>
        Review Plan
      </Label>
      {!review && !error && (
        <Label theme={theme} muted>
          Loading Plan review…
        </Label>
      )}
      {review && (
        <>
          <Label theme={theme} muted>
            {awaiting ? 'Awaiting approval' : 'Approved'} · Revision {review.revision.slice(0, 12)}
          </Label>
          <Markdown>{review.markdown}</Markdown>
          {review.goal && (
            <>
              <Label theme={theme} heading>
                {review.goal.title}
              </Label>
              <Label theme={theme} muted>
                Goal revision {review.goal.revision.slice(0, 12)}
              </Label>
              <Markdown>{review.goal.markdown}</Markdown>
            </>
          )}
          {blockers.length > 0 && (
            <View style={{ gap: 4 }}>
              <Label theme={theme}>
                Answer these decisions in the native conversation, then refresh.
              </Label>
              {[...new Set(blockers)].map((blocker) => (
                <Text key={blocker} style={{ color: theme.colors.statusDanger }}>
                  {blocker}
                </Text>
              ))}
            </View>
          )}
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {awaiting && (
              <>
                <Action
                  theme={theme}
                  title="Approve Plan"
                  disabled={actionsDisabled || blockers.length > 0}
                  onPress={() => void submit('approve')}
                />
                {review.goal && !review.goal.approved && (
                  <Action
                    theme={theme}
                    title="Approve & Start Goal"
                    disabled={actionsDisabled || blockers.length > 0}
                    onPress={() => void submit('approve-and-start')}
                  />
                )}
                <Action
                  theme={theme}
                  title="Reject Plan"
                  disabled={actionsDisabled}
                  onPress={() => void submit('reject')}
                />
              </>
            )}
            {!awaiting && review.goal && !review.goal.approved && (
              <Action
                theme={theme}
                title="Start Goal"
                disabled={actionsDisabled || blockers.length > 0}
                onPress={() => void submit('start')}
              />
            )}
            <Action theme={theme} title="Refresh review" disabled={busy} onPress={refresh} />
          </View>
        </>
      )}
      {confirmation && (
        <Text accessibilityLiveRegion="polite" style={{ color: theme.colors.foreground }}>
          {confirmation}
        </Text>
      )}
      {error && (
        <>
          <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>
            {error}
            {review ? ' Refresh this review before trying again.' : ''}
          </Text>
          {!review && <Action theme={theme} title="Refresh review" onPress={refresh} />}
        </>
      )}
    </View>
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
        'kind' in selection ? (
          <WorkflowReview
            key={JSON.stringify([key, revision, selection])}
            selection={selection}
            theme={theme}
          />
        ) : (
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
        )
      ) : (
        <Text style={{ color: theme.colors.foregroundMuted }}>Open a document from Tasks.</Text>
      )}
    </ScrollView>
  );
}
