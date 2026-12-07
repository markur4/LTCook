import { useCallback, useEffect, useRef, useState } from 'react';
import { Linking, Text, TextInput, View } from 'react-native';
import {
  useRpc,
  useSubscription,
  useTabState,
  type PluginAgentPanelProps,
  type PluginClientContext,
  type PluginTimelineItemProps,
} from '@getpaseo/plugin/client';
import { Markdown, ScrollView } from '@getpaseo/plugin/client/ui';
import { z } from 'zod';
import {
  WorkflowDocumentRequestSchema,
  WORKFLOW_QUESTION_PREVIEW_LENGTH,
  workflowControlRpc,
  workflowDocumentRpc,
  workingWorkflowFileRpc,
  type WorkingWorkflowFile,
  workflowReviewRpc,
  workflowStateSubscription,
  type WorkflowControlCommand,
  type WorkflowControlState,
  type WorkflowDecision,
  type WorkflowQuestion,
  type WorkflowChatRequest,
  type WorkflowDocumentResultSchema,
} from '../../shared/workflow';
import { Action, Label, type Theme } from '../components/PanelChrome';

export const WORKFLOW_DOCUMENT_PANEL_ID = 'workflow-document';

const documentSelection = WorkflowDocumentRequestSchema.required({ leaderAgentId: true });
const selectionSchema = documentSelection;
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

type Review = z.infer<typeof workflowReviewRpc.output>;
type DocumentResult = z.infer<typeof WorkflowDocumentResultSchema>;

export const workflowDocumentTitles = {
  goal: 'Goal',
  design: 'Design',
  plan: 'Plan',
  tasks: 'Tasks',
} as const;

const pendingSelections = new Map<string, DocumentSelection>();

function selectionKey(hostId: string, workspaceId: string, leaderAgentId: string): string {
  return JSON.stringify([hostId, workspaceId, leaderAgentId]);
}

function openSelection(
  client: Pick<PluginClientContext, 'openPanel'>,
  hostId: string,
  workspaceId: string,
  selection: DocumentSelection,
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
  const label = decisionLabels[decision.category];
  return (
    <View style={{ gap: 6 }}>
      <Label theme={theme} heading>
        {label}
      </Label>
      <Label theme={theme}>{decision.prompt}</Label>
      <QuestionAnswerInput theme={theme} disabled={disabled} submit={submit} label={label} />
    </View>
  );
}

function QuestionAnswerInput({
  theme,
  disabled,
  label,
  submit,
}: {
  theme: Theme;
  disabled: boolean;
  label: string;
  submit(answer: string): void;
}) {
  const [answer, setAnswer] = useState('');
  return (
    <View style={{ gap: 6 }}>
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

function SharedQuestion({
  agentId,
  questionId,
  preview,
  initial,
  theme,
}: {
  agentId: string;
  questionId: string;
  preview: string;
  initial?: WorkflowQuestion;
  theme: Theme;
}) {
  const control = useRpc(workflowControlRpc);
  const [confirmed, setConfirmed] = useState<WorkflowQuestion>();
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useSubscription(workflowStateSubscription, { agentId }, (event) => {
    if (event.kind === 'snapshot') {
      const current = event.snapshot.questions?.find(({ id }) => id === questionId);
      if (current)
        setConfirmed((prior) => (!prior || current.revision >= prior.revision ? current : prior));
    }
  });
  const question = confirmed ?? initial;
  async function respond(answer: NonNullable<WorkflowQuestion['answer']>) {
    if (busy || question?.status !== 'pending') return;
    setBusy(true);
    setError(undefined);
    try {
      const state = await control({
        agentId,
        command: {
          type: 'question.answer',
          questionId,
          expectedRevision: question.revision,
          answer,
        },
      });
      setConfirmed(state.questions?.find(({ id }) => id === questionId));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not save your answer.');
    } finally {
      setBusy(false);
    }
  }
  const answer = question?.answer;
  const approval =
    question?.subject.kind === 'plan-approval' &&
    question.subject.planId &&
    question.subject.presentationId
      ? { planId: question.subject.planId, presentationId: question.subject.presentationId }
      : undefined;
  return (
    <View
      style={{ gap: 6 }}
      testID={
        approval ? `ltcook-approval-${approval.presentationId}` : `ltcook-question-${questionId}`
      }
    >
      <Label theme={theme} heading>
        {question?.prompt ?? preview}
      </Label>
      {question?.attachment && <Markdown>{question.attachment.markdown}</Markdown>}
      {approval &&
        (review ? (
          <WorkflowReview agentId={agentId} {...approval} theme={theme} />
        ) : (
          <Action theme={theme} title="Review Plan" onPress={() => setReview(true)} />
        ))}
      {question && (
        <>
          <Label theme={theme}>{question.whyNow}</Label>
          <Label theme={theme} muted>
            {question.evidence}
          </Label>
          <Label theme={theme} muted>
            {question.reason}
          </Label>
        </>
      )}
      {question?.status === 'pending' && (
        <>
          {!approval &&
            question.options.map((option, index) => (
              <View key={option.id} style={{ gap: 4 }}>
                <Action
                  theme={theme}
                  title={
                    index === 0 && question.recommendation
                      ? `${option.label} (Recommended)`
                      : option.label
                  }
                  disabled={busy}
                  onPress={() => void respond({ kind: 'option', optionId: option.id })}
                />
                <Label theme={theme} muted>
                  {option.consequence}
                </Label>
                {index === 0 && question.recommendation && (
                  <Label theme={theme}>{question.recommendation}</Label>
                )}
              </View>
            ))}
          <QuestionAnswerInput
            theme={theme}
            label="Question"
            disabled={busy}
            submit={(text) => void respond({ kind: 'text', text })}
          />
        </>
      )}
      {answer && (
        <Label theme={theme} muted>
          Answered ·{' '}
          {answer.kind === 'text'
            ? answer.text
            : question?.options.find(({ id }) => id === answer.optionId)?.label}
        </Label>
      )}
      {question?.status === 'superseded' && (
        <Label theme={theme} muted>
          Question superseded
        </Label>
      )}
      {error && (
        <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>
          {error}
        </Text>
      )}
    </View>
  );
}

function WorkflowReview({
  agentId,
  planId,
  presentationId,
  theme,
}: {
  agentId: string;
  planId: string;
  presentationId: string;
  theme: Theme;
}) {
  const request = useRpc(workflowReviewRpc);
  const control = useRpc(workflowControlRpc);
  const [attempt, setAttempt] = useState(0);
  const [review, setReview] = useState<Review>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [refreshRequired, setRefreshRequired] = useState(false);
  const [confirmation, setConfirmation] = useState<string>();
  const inFlight = useRef(false);

  useEffect(() => {
    let active = true;
    void request({ agentId, planId }).then(
      (value) => {
        if (!active) return;
        if (value.planId === planId && value.presentationId === presentationId) setReview(value);
        else setError('This Plan has a newer revision. Review the latest request in chat.');
      },
      (failure: unknown) => {
        if (active)
          setError(failure instanceof Error ? failure.message : 'Could not load the Plan review.');
      },
    );
    return () => {
      active = false;
    };
  }, [agentId, attempt, planId, presentationId, request]);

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
    setError(undefined);
    try {
      await control({ agentId, command });
      if (action === 'revise') setReview(undefined);
      else if (action === 'reject') setReview({ ...review, stage: 'rejected' });
      else setReview({ ...review, stage: 'approved' });
      setRefreshRequired(action !== 'approve');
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
      setRefreshRequired(true);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  const blockers = review?.blockingDecisions ?? [];
  const awaiting = review?.stage === 'awaiting-approval';
  const rejected = review?.stage === 'rejected';
  const stageLabel = awaiting ? 'Awaiting approval' : rejected ? 'Rejected' : 'Approved';
  const actionsDisabled = refreshRequired || busy;
  return (
    <View testID="ltcook-workflow-review" style={{ gap: 12 }}>
      <Label theme={theme} heading>
        Review Plan
      </Label>
      {!review && !error && !confirmation && (
        <Label theme={theme} muted>
          Loading Plan review…
        </Label>
      )}
      {review && (
        <>
          <Label theme={theme} muted>
            {stageLabel} · Revision {review.revision.slice(0, 12)}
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
            {(awaiting || rejected) && (
              <Action
                theme={theme}
                title="Revise Plan"
                disabled={busy || (!!confirmation && !rejected)}
                onPress={() => void submit('revise')}
              />
            )}
            {review.stage === 'approved' && review.goal && !review.goal.approved && (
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

export function WorkflowChat({
  agentId,
  item,
  theme,
}: PluginTimelineItemProps<WorkflowChatRequest>) {
  const data = item.data;
  const [expanded, setExpanded] = useState(false);
  const [answer, setAnswer] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const control = useRpc(workflowControlRpc);
  const [current, setCurrent] = useState<WorkflowControlState>();
  useEffect(() => {
    let active = true;
    void control({ agentId }).then(
      (value) => {
        if (active) setCurrent(value);
      },
      (failure: unknown) => {
        if (active)
          setError(failure instanceof Error ? failure.message : 'Could not check this request.');
      },
    );
    return () => {
      active = false;
    };
  }, [agentId, control]);

  if (data.kind === 'durable-question') {
    return (
      <SharedQuestion
        agentId={agentId}
        questionId={data.questionId}
        preview={data.promptPreview}
        initial={current?.questions?.find(({ id }) => data.questionId === id)}
        theme={theme}
      />
    );
  }

  if (data.kind === 'approval') {
    const isCurrent =
      current?.workflow?.planId === data.planId && current.presentationId === data.presentationId;
    const heading = !current
      ? 'Plan review'
      : !isCurrent
        ? 'Earlier Plan revision'
        : current.approval === 'rejected'
          ? 'Plan rejected'
          : current.approval === 'approved'
            ? 'Plan approved'
            : 'Plan ready for review';
    return (
      <View style={{ gap: 6 }} testID={`ltcook-approval-${data.presentationId}`}>
        {expanded ? (
          <WorkflowReview
            agentId={agentId}
            planId={data.planId}
            presentationId={data.presentationId}
            theme={theme}
          />
        ) : (
          <>
            <Label theme={theme} heading>
              {heading}
            </Label>
            {(!current || isCurrent) && (
              <Action theme={theme} title="Review Plan" onPress={() => setExpanded(true)} />
            )}
          </>
        )}
      </View>
    );
  }
  const { planId } = data;
  const pending =
    current?.workflow?.planId === planId
      ? current.pendingDecisions?.find(
          ({ id, prompt }) =>
            id === data.decisionId &&
            prompt.slice(0, WORKFLOW_QUESTION_PREVIEW_LENGTH) === data.promptPreview,
        )
      : undefined;
  async function respond(value: string) {
    if (busy || !pending) return;
    setBusy(true);
    setError(undefined);
    try {
      await control({
        agentId,
        command: {
          type: 'decision.answer',
          planId,
          decisionId: pending.id,
          expectedPrompt: pending.prompt,
          answer: value,
        },
      });
      setAnswer(value);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not save your answer.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={{ gap: 6 }} testID="ltcook-workflow-question">
      {pending && !answer ? (
        <WorkflowDecisionInput
          decision={pending}
          theme={theme}
          disabled={busy}
          submit={(value) => void respond(value)}
        />
      ) : (
        <>
          <Label theme={theme}>{pending?.prompt ?? data.promptPreview}</Label>
          {answer && (
            <Label theme={theme} muted>
              Answered · {answer}
            </Label>
          )}
          {current && !pending && !answer && (
            <Label theme={theme} muted>
              Question closed
            </Label>
          )}
        </>
      )}
      {error && (
        <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>
          {error}
        </Text>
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
      ) : (
        <Text style={{ color: theme.colors.foregroundMuted }}>Open a document from Tasks.</Text>
      )}
    </ScrollView>
  );
}
