import { useCallback, useEffect, useRef, useState } from 'react';
import { Linking, Text, TextInput, View } from 'react-native';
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
  workingWorkflowFileRpc,
  type WorkingWorkflowFile,
  workflowReviewRpc,
  type WorkflowControlCommand,
  type WorkflowDecision,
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
export type OpenWorkingFile = (input: {
  workspaceId: string;
  path: string;
  managed: {
    agentId: string;
    automatic: boolean;
    read(): Promise<WorkingWorkflowFile>;
    review(expectedDigest: string): Promise<WorkingWorkflowFile>;
  };
}) => void;

export type WorkingFileNavigation = {
  openFileAtRange?: OpenWorkingFile;
  withWorkingFilesSaved?: (agentId: string, operation: () => Promise<void>) => Promise<void>;
};

export function useOpenWorkingFile(open: OpenWorkingFile | undefined, workspaceId: string) {
  const request = useRpc(workingWorkflowFileRpc);
  return useCallback(
    async (
      selection: DocumentSelection,
      relevant: () => boolean = () => true,
      automatic = false,
    ) => {
      if (!open) return false;
      const result = await request({ ...selection, action: 'locate' });
      if (result.kind !== 'file' || !relevant()) return false;
      const bound = { ...selection, expectedFile: result.file };
      open({
        workspaceId,
        path: result.file,
        managed: {
          agentId: selection.leaderAgentId,
          automatic,
          read: () => request({ ...bound, action: 'status' }),
          review: (expectedDigest) => request({ ...bound, action: 'review', expectedDigest }),
        },
      });
      return true;
    },
    [open, request, workspaceId],
  );
}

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

const decisionLabels: Record<WorkflowDecision['category'], string> = {
  intent: 'Intent',
  'breaking-changes': 'Breaking changes',
  verification: 'Verification',
  other: 'Plan decision',
};

export function WorkflowDecisionInput({
  decision,
  theme,
  disabled,
  submit,
}: {
  decision: WorkflowDecision;
  theme: Theme;
  disabled: boolean;
  submit(answer: string): void;
}) {
  const [answer, setAnswer] = useState('');
  const label = decisionLabels[decision.category];
  return (
    <View style={{ gap: 6 }}>
      <Label theme={theme} heading>
        {label}
      </Label>
      <Label theme={theme}>{decision.prompt}</Label>
      <TextInput
        accessibilityLabel={`Answer · ${label}`}
        editable={!disabled}
        value={answer}
        onChangeText={setAnswer}
        style={{
          color: theme.colors.foreground,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 6,
          padding: 8,
        }}
      />
      <Action
        theme={theme}
        title={`Submit answer · ${label}`}
        disabled={disabled || !answer.trim()}
        onPress={() => submit(answer.trim())}
      />
    </View>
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

  async function submit(action: 'approve' | 'reject' | 'approve-and-start' | 'start' | 'revise') {
    if (!review || (refreshRequired && action !== 'revise') || inFlight.current) return;
    const goal = review.goal;
    if ((action === 'approve-and-start' || action === 'start') && !goal) return;
    const displayed = {
      planId,
      presentationId: review.presentationId,
      revision: review.revision,
    };
    let command: WorkflowControlCommand;
    if (action === 'revise') {
      command = {
        type: 'planning.continue',
        planId,
        expectedPresentationId: review.presentationId,
      };
    } else if (action === 'start' && goal) {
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
        action === 'revise'
          ? 'Plan revision started. Open the Tasks or Activity panel to follow preparation.'
          : action === 'reject'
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

  async function answer(decision: WorkflowDecision, value: string) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      await control({
        agentId,
        command: {
          type: 'decision.answer',
          planId,
          decisionId: decision.id,
          expectedPrompt: decision.prompt,
          answer: value,
        },
      });
      refresh();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not record the decision.');
      setRefreshRequired(true);
    } finally {
      inFlight.current = false;
      setBusy(false);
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
          <Label theme={theme} heading>
            Execution scope
          </Label>
          <Text selectable style={{ color: theme.colors.foreground, fontFamily: 'monospace' }}>
            {JSON.stringify(review.passSpecs, null, 2)}
          </Text>
          {review.goal && (
            <>
              <Label theme={theme} heading>
                {review.goal.title}
              </Label>
              <Label theme={theme} muted>
                Goal revision {review.goal.revision.slice(0, 12)}
              </Label>
              <Markdown>{review.goal.markdown}</Markdown>
              <Label theme={theme} heading>
                Goal pursuit strategy and required evidence
              </Label>
              <Text selectable style={{ color: theme.colors.foreground, fontFamily: 'monospace' }}>
                {JSON.stringify(
                  {
                    strategy: review.goal.strategy,
                    requiredEvidence: review.goal.requiredEvidence,
                  },
                  null,
                  2,
                )}
              </Text>
            </>
          )}
          {blockers.map((decision) => (
            <WorkflowDecisionInput
              key={JSON.stringify([decision.id, decision.prompt])}
              decision={decision}
              theme={theme}
              disabled={actionsDisabled}
              submit={(value) => void answer(decision, value)}
            />
          ))}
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
                  title="Revise Plan"
                  disabled={busy || !!confirmation}
                  onPress={() => void submit('revise')}
                />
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
  navigation,
}: PluginAgentPanelProps) {
  const key = selectionKey(host.id, workspaceId, params.agentId);
  const [persisted, setPersisted] = useTabState(tab, selectionSchema.nullable(), null);
  const selection = pendingSelections.get(key) ?? persisted;
  const open = (navigation as WorkingFileNavigation | undefined)?.openFileAtRange;
  const openWorking = useOpenWorkingFile(open, workspaceId);
  const [unavailable, setUnavailable] = useState(false);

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
            {open && (
              <Action
                theme={theme}
                title={`Open working ${workflowDocumentTitles[selection.document]}`}
                onPress={() => {
                  setUnavailable(false);
                  void openWorking(selection).then(
                    (opened) => setUnavailable(!opened),
                    () => setUnavailable(true),
                  );
                }}
              />
            )}
            {unavailable && <Label theme={theme}>The working file is unavailable.</Label>}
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
