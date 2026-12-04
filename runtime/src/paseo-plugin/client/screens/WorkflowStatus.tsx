import { useState } from 'react';
import { Linking, Text, TextInput, View } from 'react-native';
import {
  useAgent,
  type PluginClientContext,
  type PluginWorkspacePanelProps,
} from '@getpaseo/plugin/client';
import { Select } from '@getpaseo/plugin/client/ui';
import {
  workflowAgentMetadataKey,
  type WorkflowControlCommand,
  type WorkflowSnapshot,
} from '../../shared/workflow';
import {
  modeOptions,
  useWorkflowState,
  workflowGoalLabels,
  workflowModeLabels,
} from '../components/ModeComposerItem';
import { Action, Card, Label, type Theme } from '../components/PanelChrome';
import {
  openWorkflowDocument,
  openWorkflowReview,
  useOpenWorkingFile,
  WorkflowDecisionInput,
  workflowDocumentTitles,
  type WorkingFileNavigation,
} from './WorkflowDocument';

const phaseGroups = {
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

const documentKinds = ['goal', 'design', 'plan', 'tasks'] as const;
type DocumentKind = (typeof documentKinds)[number];
type StartKind = 'goal' | 'design' | 'plan' | 'attach';
type WorkflowStatusProps = {
  agentId: string;
  theme: Theme;
  client: Pick<PluginClientContext, 'openPanel'>;
  hostId: string;
  workspaceId: string;
  navigation?: PluginWorkspacePanelProps['navigation'];
  fallback?: { workflow: WorkflowSnapshot; sessionId: string };
  surface?: 'activity' | 'team';
};

export function WorkflowStatus(props: WorkflowStatusProps) {
  const [attempt, setAttempt] = useState(0);
  const managed = useAgent(
    props.agentId,
    ({ metadata }) => metadata[workflowAgentMetadataKey] === props.agentId,
  );
  if (!managed && !props.fallback) return null;
  return (
    <ObservedWorkflowStatus
      key={JSON.stringify([props.hostId, props.workspaceId, props.agentId, attempt])}
      {...props}
      managed={managed === true}
      onReconnect={() => setAttempt((value) => value + 1)}
    />
  );
}

function ObservedWorkflowStatus({
  agentId,
  theme,
  client,
  hostId,
  workspaceId,
  navigation,
  fallback,
  surface,
  onReconnect,
  managed,
}: WorkflowStatusProps & { managed: boolean; onReconnect(): void }) {
  const observed = useWorkflowState(agentId);
  const state = observed.snapshot?.leaderAgentId === agentId ? observed.snapshot : undefined;
  const workflow = state ? state.workflow : fallback?.workflow;
  const sessionId = state?.sessionId ?? fallback?.sessionId;
  const goal = state?.goal;
  const unavailable = !state || observed.stale || observed.busy;
  const activeGoal = Boolean(goal && !['completed', 'abandoned'].includes(goal.status));
  const canPause = goal && ['pursuing', 'blocked'].includes(goal.status);
  const [failedTarget, setFailedTarget] = useState<string>();
  const [startKind, setStartKind] = useState<StartKind>();
  const [title, setTitle] = useState('');
  const [goalDetails, setGoalDetails] = useState('');
  const [confirmAbandonment, setConfirmAbandonment] = useState<{ id: string; version: number }>();
  const workingNavigation = navigation as WorkingFileNavigation | undefined;
  const openWorking = useOpenWorkingFile(workingNavigation?.openFileAtRange, workspaceId);

  if (!state && !workflow) {
    return managed ? (
      <Card theme={theme}>
        <Label theme={theme}>Connecting to LTCook workflow…</Label>
        <Action theme={theme} title="Refresh workflow" onPress={onReconnect} />
      </Card>
    ) : null;
  }
  const pass = workflow?.pass;
  const pullRequest = workflow?.pullRequest ?? workflow?.planAnchorPullRequest;
  const canStartPreparation = !workflow || workflow.mode === 'complete';
  const canReview =
    workflow &&
    (workflow.approvalPending ||
      (activeGoal && goal?.status === 'preparing' && goal.planId === workflow.planId));

  async function openDocument(document: DocumentKind, working = false) {
    if (!sessionId) return;
    const goalDocument = document === 'goal' ? goal : undefined;
    const planId = goalDocument ? goalDocument.planId : workflow?.planId;
    const reference = workflow?.documents[document];
    setFailedTarget(undefined);
    try {
      const selection = {
        sessionId,
        leaderAgentId: agentId,
        planId,
        ...(goalDocument && { goalId: goalDocument.id }),
        passId: planId && planId === workflow?.planId ? pass?.id : undefined,
        document,
        tasksScopeId: document === 'tasks' ? workflow?.tasksScopeId : undefined,
      };
      if (working && (await openWorking(selection))) return;
      if (
        reference?.kind === 'published' &&
        !reference.parts?.length &&
        planId === workflow?.planId
      ) {
        openLink(reference.url, workflowDocumentTitles[document]);
        return;
      }
      openWorkflowDocument(client, hostId, workspaceId, selection);
    } catch {
      setFailedTarget(workflowDocumentTitles[document]);
    }
  }

  function openReview() {
    if (!workflow) return;
    setFailedTarget(undefined);
    try {
      openWorkflowReview(client, hostId, workspaceId, {
        leaderAgentId: agentId,
        planId: workflow.planId,
      });
    } catch {
      setFailedTarget('Plan review');
    }
  }

  function openLink(url: string, title: string) {
    setFailedTarget(undefined);
    void Linking.openURL(url).catch(() => setFailedTarget(title));
  }

  async function begin() {
    const name = title.trim();
    if (!name || !startKind) return;
    const details = goalDetails.trim();
    const command: WorkflowControlCommand =
      startKind === 'goal' || startKind === 'attach'
        ? {
            type: 'goal.register',
            title: name,
            ...(details ? { markdown: `# ${name}\n\n${details}\n` } : {}),
            ...(startKind === 'attach' && workflow ? { planId: workflow.planId } : {}),
          }
        : {
            type: startKind === 'design' ? 'planning.design.start' : 'planning.start',
            title: name,
            ...(activeGoal && goal?.status === 'preparing' ? { goalId: goal.id } : {}),
          };
    if (await observed.send(command)) {
      setTitle('');
      setGoalDetails('');
      setStartKind(undefined);
    }
  }

  async function controlGoal(action: 'pause' | 'resume' | 'abandon', edit = false) {
    if (!goal) return;
    const confirmed = await observed.send(
      {
        type: 'goal.control',
        goalId: goal.id,
        expectedVersion: goal.version,
        action,
      },
      action === 'resume' ? workingNavigation?.withWorkingFilesSaved : undefined,
    );
    if (confirmed && edit) await openDocument('goal', true);
  }

  const confirmingAbandonment =
    goal !== undefined &&
    confirmAbandonment !== undefined &&
    goal.id === confirmAbandonment.id &&
    goal.version === confirmAbandonment.version;
  const blockers = [
    ...new Set([...(workflow?.blockers ?? []), ...(goal?.blocker ? [goal.blocker] : [])]),
  ];

  return (
    <View testID={surface ? `ltcook-${surface}-workflow` : 'ltcook-workflow'}>
      <Card theme={theme}>
        {workflow && (
          <Label theme={theme} heading>
            {phaseGroups[workflow.mode]} · {phaseLabels[workflow.phase]}
          </Label>
        )}
        {state && (
          <Select
            title={`LTCook Mode · ${workflowModeLabels[state.sessionMode.mode]}`}
            icon="Layers"
            value={state.sessionMode.mode}
            options={[...modeOptions]}
            disabled={unavailable}
            onValueChange={({ value }) => {
              if (value !== state.sessionMode.mode)
                void observed.send(
                  {
                    type: 'mode.set',
                    mode: value,
                    expectedRevision: state.sessionMode.revision,
                  },
                  workingNavigation?.withWorkingFilesSaved,
                );
            }}
          />
        )}
        {goal && (
          <Label theme={theme}>
            {workflowGoalLabels[goal.status]} · {goal.title}
          </Label>
        )}
        {workflow?.approvalPending && <Label theme={theme}>Plan approval pending</Label>}
        {state?.approval === 'approved' && <Label theme={theme}>Plan approved</Label>}
        {state?.approval === 'revoked' && <Label theme={theme}>Plan approval revoked</Label>}
        {state?.approval === 'rejected' && <Label theme={theme}>Plan rejected</Label>}
        {pass && (
          <Label theme={theme}>
            Pass {pass.index} of {pass.total} · {pass.title}
          </Label>
        )}
        {state?.activePasses
          ?.filter(({ id }) => id !== pass?.id)
          .map(({ id, title }) => (
            <Label key={id} theme={theme}>
              Active Pass · {title}
            </Label>
          ))}
        {workflow && workflow.progress.total > 0 && (
          <Label theme={theme} muted>
            {workflow.progress.completed} of {workflow.progress.total} Tasks completed
          </Label>
        )}
        {blockers.map((blocker) => (
          <Text key={blocker} style={{ color: theme.colors.statusDanger }}>
            {blocker}
          </Text>
        ))}
        {state?.blockingDecisions?.map(
          (decision) =>
            workflow && (
              <WorkflowDecisionInput
                key={JSON.stringify([decision.id, decision.prompt])}
                decision={decision}
                theme={theme}
                disabled={unavailable}
                submit={(answer) =>
                  void observed.send({
                    type: 'decision.answer',
                    planId: workflow.planId,
                    decisionId: decision.id,
                    expectedPrompt: decision.prompt,
                    answer,
                  })
                }
              />
            ),
        )}
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {documentKinds.map((document) => {
            const reference = workflow?.documents[document];
            if (document === 'goal' && !goal && !reference) return null;
            if (document !== 'goal' && !workflow) return null;
            const canOpen =
              (document === 'goal' && goal && goal.planId !== workflow?.planId) ||
              reference?.kind === 'local' ||
              reference?.kind === 'published' ||
              (document === 'goal' && goal && !reference && state);
            return (
              <Action
                key={document}
                theme={theme}
                title={workflowDocumentTitles[document]}
                disabled={!canOpen || observed.stale}
                onPress={() => void openDocument(document)}
              />
            );
          })}
          {workflow && (
            <Action
              theme={theme}
              title="Pull Request"
              disabled={!pullRequest}
              onPress={() => {
                if (pullRequest) openLink(pullRequest, 'Pull Request');
              }}
            />
          )}
          {workflow?.planAnchorPullRequest &&
            workflow.pullRequest &&
            workflow.planAnchorPullRequest !== workflow.pullRequest && (
              <Action
                theme={theme}
                title="Plan Pull Request"
                onPress={() => openLink(workflow.planAnchorPullRequest!, 'Plan Pull Request')}
              />
            )}
          {canReview && (
            <Action theme={theme} title="Review Plan" disabled={unavailable} onPress={openReview} />
          )}
          {state?.canRevise && workflow && (
            <Action
              theme={theme}
              title="Revise Plan"
              disabled={unavailable}
              onPress={() =>
                void observed.send({
                  type: 'planning.continue',
                  planId: workflow.planId,
                  expectedPresentationId: state.presentationId,
                })
              }
            />
          )}
          {state?.canContinue && workflow && (
            <Action
              theme={theme}
              title="Continue to Plan"
              disabled={unavailable}
              onPress={() =>
                void observed.send({ type: 'planning.continue', planId: workflow.planId })
              }
            />
          )}
        </View>
        {state && (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {canStartPreparation && (
              <>
                <Action
                  theme={theme}
                  title="Start Design"
                  disabled={unavailable}
                  onPress={() => setStartKind('design')}
                />
                <Action
                  theme={theme}
                  title="Start Plan"
                  disabled={unavailable}
                  onPress={() => setStartKind('plan')}
                />
              </>
            )}
            {!activeGoal && (
              <>
                <Action
                  theme={theme}
                  title="New Goal"
                  disabled={unavailable}
                  onPress={() => setStartKind('goal')}
                />
                {workflow &&
                  !workflow.approvalPending &&
                  workflow.mode !== 'preparation' &&
                  workflow.phase !== 'abandoned' && (
                    <Action
                      theme={theme}
                      title="Use this Plan for a Goal"
                      disabled={unavailable}
                      onPress={() => setStartKind('attach')}
                    />
                  )}
              </>
            )}
            {canPause && (
              <Action
                theme={theme}
                title="Pause Goal"
                disabled={unavailable}
                onPress={() => void controlGoal('pause')}
              />
            )}
            {canPause && workingNavigation?.openFileAtRange && (
              <Action
                theme={theme}
                title="Pause to edit"
                disabled={unavailable}
                onPress={() => void controlGoal('pause', true)}
              />
            )}
            {goal && ['paused', 'blocked'].includes(goal.status) && (
              <Action
                theme={theme}
                title="Resume Goal"
                disabled={unavailable}
                onPress={() => void controlGoal('resume')}
              />
            )}
            {goal && activeGoal && (
              <Action
                theme={theme}
                title="Abandon Goal"
                disabled={unavailable || confirmingAbandonment}
                onPress={() => setConfirmAbandonment({ id: goal.id, version: goal.version })}
              />
            )}
          </View>
        )}
        {state && startKind && (
          <View style={{ gap: 8 }}>
            <TextInput
              accessibilityLabel={
                startKind === 'goal' || startKind === 'attach' ? 'Goal title' : 'Plan title'
              }
              value={title}
              onChangeText={setTitle}
              placeholder={
                startKind === 'goal' || startKind === 'attach' ? 'Goal title' : 'Plan title'
              }
              placeholderTextColor={theme.colors.foregroundMuted}
              style={{
                color: theme.colors.foreground,
                borderColor: theme.colors.border,
                borderWidth: 1,
                borderRadius: 6,
                padding: 8,
              }}
            />
            {(startKind === 'goal' || startKind === 'attach') && (
              <TextInput
                accessibilityLabel="Goal details"
                value={goalDetails}
                onChangeText={setGoalDetails}
                placeholder="Goal details (optional)"
                placeholderTextColor={theme.colors.foregroundMuted}
                multiline
                style={{
                  color: theme.colors.foreground,
                  borderColor: theme.colors.border,
                  borderWidth: 1,
                  borderRadius: 6,
                  minHeight: 76,
                  padding: 8,
                  textAlignVertical: 'top',
                }}
              />
            )}
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              <Action
                theme={theme}
                title={
                  startKind === 'goal' || startKind === 'attach'
                    ? 'Register Goal'
                    : startKind === 'design'
                      ? 'Create Design'
                      : 'Create Plan'
                }
                disabled={unavailable || !title.trim()}
                onPress={() => void begin()}
              />
              <Action theme={theme} title="Cancel" onPress={() => setStartKind(undefined)} />
            </View>
          </View>
        )}
        {goal && confirmingAbandonment && (
          <View style={{ gap: 8 }}>
            <Label theme={theme}>
              End pursuit of “{goal.title}”? Existing records will remain available.
            </Label>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              <Action
                theme={theme}
                title="Confirm abandonment"
                disabled={unavailable}
                onPress={() => void controlGoal('abandon')}
              />
              <Action
                theme={theme}
                title="Cancel"
                onPress={() => setConfirmAbandonment(undefined)}
              />
            </View>
          </View>
        )}
        {(observed.error || failedTarget || observed.stale) && (
          <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>
            {observed.error ??
              (failedTarget ? `Could not open ${failedTarget}.` : 'Workflow status is stale.')}
          </Text>
        )}
        {observed.stale && <Action theme={theme} title="Refresh workflow" onPress={onReconnect} />}
      </Card>
    </View>
  );
}
