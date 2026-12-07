import { useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import {
  useAgent,
  useComposer,
  useRpc,
  useSubscription,
  type PluginClientContext,
  type PluginComposerItemProps,
  type PluginButton,
} from '@getpaseo/plugin/client';
import { useToast } from '@getpaseo/plugin/client/ui';
import {
  codexPermissionsRpc,
  workflowAgentMetadataKey,
  workflowControlRpc,
  workflowStateSubscription,
  type WorkflowControlCommand,
  type WorkflowControlState,
} from '../../shared/workflow';
import { TASKS_PANEL_ID } from '../explorer-panels';
import {
  openWorkflowDocument,
  useOpenWorkingFile,
  type WorkingFileNavigation,
} from '../screens/WorkflowDocument';

const actionLabels = {
  'continue-to-plan': 'Continue to Plan',
  'finish-design': 'Finish Design',
  'present-plan': 'Open presented Plan',
  'pause-goal': 'Pause Goal',
  'resume-goal': 'Resume Goal',
  'complete-goal': 'Check Goal completion',
} as const;

export const workflowGoalLabels = {
  preparing: 'Preparing Goal',
  pursuing: 'Pursuing Goal',
  pausing: 'Pausing Goal',
  paused: 'Goal paused',
  blocked: 'Goal blocked',
  completed: 'Goal completed',
  abandoned: 'Goal abandoned',
} as const;

const documentColors = {
  design: '#a78bfa',
  plan: '#38bdf8',
  goal: '#34d399',
} as const;

/** Scope callers by native agent ID with a React key. Keep streamed confirmations ahead of RPC replies. */
export function useWorkflowState(agentId: string) {
  const request = useRpc(workflowControlRpc);
  const [snapshot, setSnapshot] = useState<WorkflowControlState>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const streamSequence = useRef(0);
  const stream = useSubscription(workflowStateSubscription, { agentId }, (event) => {
    streamSequence.current++;
    setSnapshot(event.kind === 'snapshot' ? event.snapshot : undefined);
  });
  const stale = stream.status === 'closed' || stream.status === 'error';

  async function send(
    command: WorkflowControlCommand,
    withWorkingFilesSaved?: WorkingFileNavigation['withWorkingFilesSaved'],
  ): Promise<boolean> {
    if (inFlight.current || stale || !snapshot) return false;
    inFlight.current = true;
    const sequence = streamSequence.current;
    setBusy(true);
    setError(undefined);
    try {
      const confirm = async () => {
        const confirmed = await request({ agentId, command });
        if (sequence === streamSequence.current) setSnapshot(confirmed);
      };
      if (withWorkingFilesSaved) await withWorkingFilesSaved(agentId, confirm);
      else await confirm();
      return true;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'LTCook could not confirm the change.');
      return false;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return { snapshot, stale, busy, error, send };
}

type ModeComposerProps = PluginComposerItemProps &
  WorkingFileNavigation & {
    client: Pick<PluginClientContext, 'addComposerPill' | 'openPanel'>;
  };

export function ModeComposerItem(props: ModeComposerProps) {
  const composer = useComposer();
  const metadata = composer.agent.metadata[workflowAgentMetadataKey];
  return composer.context === 'agent' && typeof metadata === 'string' && metadata ? (
    <BoundModeComposer
      key={JSON.stringify([props.host.id, metadata])}
      {...props}
      agentId={metadata}
    />
  ) : null;
}

function BoundModeComposer(props: ModeComposerProps & { agentId: string }) {
  const native = useAgent(props.agentId, ({ hostId, workspaceId, metadata }) => ({
    hostId,
    workspaceId,
    workflowAgentId: metadata[workflowAgentMetadataKey],
  }));
  if (
    native?.hostId !== props.host.id ||
    native.workflowAgentId !== props.agentId ||
    !native.workspaceId
  )
    return null;
  return <ModeControls {...props} workspaceId={native.workspaceId} />;
}

function ModeControls({
  agentId,
  host,
  workspaceId,
  client,
  openFileAtRange,
  withWorkingFilesSaved,
}: ModeComposerProps & { agentId: string; workspaceId: string }) {
  const { agent } = useComposer();
  const state = useWorkflowState(agentId);
  const toast = useToast();
  const codex = agent.provider?.split('/')[0] === 'codex';
  const readPermissions = useRpc(codexPermissionsRpc);
  const current = useRef(state);
  current.current = state;
  const snapshot = state.snapshot?.leaderAgentId === agentId ? state.snapshot : undefined;
  const mode = snapshot?.sessionMode.mode;
  const openWorking = useOpenWorkingFile(openFileAtRange, workspaceId);
  const opened = useRef<string | undefined>(undefined);
  const modes = snapshot?.modeSelections;
  const actions = snapshot?.modeActions;
  const selectedMode = modes?.find(({ id }) => id === mode);
  const label = selectedMode?.available
    ? selectedMode.name
    : `${selectedMode?.name ?? mode} (unavailable)`;
  const { document, goalId, planId } = snapshot?.modeDocument ?? {};
  const sessionId = snapshot?.sessionId;
  const modeRevision = snapshot?.sessionMode.revision;
  const documentLink = document ? snapshot?.workflow?.documents[document]?.kind : undefined;
  useEffect(() => {
    if (!document || !sessionId || (!planId && !goalId)) return;
    const identity = JSON.stringify([sessionId, modeRevision, document, goalId, planId]);
    if (opened.current === identity) return;
    let active = true;
    void openWorking(
      { sessionId, leaderAgentId: agentId, document, goalId, planId },
      () => active,
      true,
    ).then(
      (success) => {
        if (success && active) opened.current = identity;
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [agentId, document, documentLink, goalId, modeRevision, openWorking, planId, sessionId]);
  const canShowMode = mode !== undefined;
  const modeRegistration = useRef<ReturnType<typeof client.addComposerPill> | undefined>(undefined);
  const modeButton = useRef<PluginButton | undefined>(undefined);
  modeButton.current =
    mode !== undefined && modes
      ? {
          title: `LTCook Mode: ${label}`,
          label,
          icon: () => (
            <View
              style={{
                width: 9,
                height: 9,
                borderRadius: 5,
                backgroundColor: document ? documentColors[document] : '#94a3b8',
              }}
            />
          ),
          disabled: state.busy || state.stale,
          behavior: {
            kind: 'menu',
            items: [
              ...modes.flatMap(({ id, name, available, preparation }) => {
                const choices = preparation?.length ? preparation : [undefined];
                return choices.map((choice) => ({
                  kind: 'item' as const,
                  id: `mode-${id}${choice ? `-${choice.id}` : ''}`,
                  title:
                    choices.length > 1 && choice
                      ? `${name} · ${choice.title} · ${choice.id.slice(0, 8)}`
                      : choice?.continuesDesign
                        ? actionLabels['continue-to-plan']
                        : name,
                  disabled: !available,
                  behavior: {
                    kind: 'action' as const,
                    onPress: async () => {
                      if (
                        current.current.snapshot?.leaderAgentId !== agentId ||
                        modeRevision === undefined
                      )
                        return;
                      await current.current.send(
                        {
                          type: 'mode.select',
                          mode: id,
                          expectedRevision: modeRevision,
                          ...(choice && { planId: choice.id }),
                        },
                        withWorkingFilesSaved,
                      );
                    },
                  },
                }));
              }),
              ...(actions ?? []).map((action) => ({
                kind: 'item' as const,
                id: action.name,
                title: actionLabels[action.name],
                behavior: {
                  kind: 'action' as const,
                  onPress: async () => {
                    if (modeRevision === undefined || !sessionId) return;
                    const confirmed = await current.current.send(
                      { type: 'mode.action', expectedRevision: modeRevision, action },
                      withWorkingFilesSaved,
                    );
                    if (confirmed && action.name === 'present-plan')
                      openWorkflowDocument(client, host.id, workspaceId, {
                        sessionId,
                        leaderAgentId: agentId,
                        planId: action.planId,
                        document: 'plan',
                      });
                  },
                },
              })),
              ...(document && sessionId
                ? [
                    {
                      kind: 'item',
                      id: 'open-working-document',
                      title: `Open ${document.toUpperCase()}.md`,
                      behavior: {
                        kind: 'action',
                        onPress: async () => {
                          const active = current.current.snapshot;
                          if (active?.leaderAgentId !== agentId || !active.modeDocument) return;
                          const opened = await openWorking({
                            sessionId: active.sessionId,
                            leaderAgentId: agentId,
                            ...active.modeDocument,
                          });
                          if (!opened)
                            toast.error(
                              'The working document is unavailable. Try again when ready.',
                            );
                        },
                      },
                    } as const,
                  ]
                : []),
              ...(codex
                ? [
                    {
                      kind: 'item',
                      id: 'codex-permissions',
                      title: 'Codex permission details',
                      behavior: {
                        kind: 'action',
                        onPress: async () => {
                          try {
                            const { observed, turnRequest } = await readPermissions({ agentId });
                            const access = current.current.snapshot?.nativeAccess;
                            toast.show(
                              [
                                access?.reason,
                                observed &&
                                  `Confirmed at thread ${observed.source} · policy ${observed.policy ?? 'unknown'} · reviewer ${observed.reviewer ?? 'unknown'} · sandbox ${observed.sandbox ?? 'unknown'} · profile ${observed.profile ?? 'unknown'}`,
                                turnRequest &&
                                  `Turn request · policy ${turnRequest.policy ?? 'unknown'} · reviewer ${turnRequest.reviewer ?? 'unknown'} · profile ${turnRequest.profile ?? 'unknown'}`,
                              ]
                                .filter(Boolean)
                                .join('\n') || 'Codex permissions are unknown.',
                            );
                          } catch {
                            toast.error('Codex permission details are unavailable.');
                          }
                        },
                      },
                    } as const,
                  ]
                : []),
            ],
          },
        }
      : undefined;
  useEffect(() => {
    if (!canShowMode || !modeButton.current) return;
    try {
      const registration = client.addComposerPill({
        id: 'workflow-mode-selector',
        workspaceId,
        agentId,
        button: modeButton.current,
      });
      modeRegistration.current = registration;
      return () => {
        registration.remove();
        if (modeRegistration.current === registration) modeRegistration.current = undefined;
      };
    } catch {
      return;
    }
  }, [agentId, canShowMode, client, workspaceId]);
  useEffect(() => {
    if (modeButton.current) modeRegistration.current?.update(modeButton.current);
  }, [
    actions,
    document,
    mode,
    modeRevision,
    modes,
    openWorking,
    sessionId,
    state.busy,
    state.stale,
    toast,
  ]);
  useEffect(() => {
    if (state.error) toast.error(state.error);
  }, [state.error, toast]);
  const goal = snapshot?.goal;
  const goalLabel =
    goal && !state.stale && !['completed', 'abandoned'].includes(goal.status)
      ? workflowGoalLabels[goal.status]
      : undefined;

  useEffect(() => {
    if (!goalLabel) return;
    let pill: ReturnType<typeof client.addComposerPill>;
    try {
      pill = client.addComposerPill({
        id: 'workflow-goal-indicator',
        workspaceId,
        agentId,
        button: {
          title: goalLabel,
          label: goalLabel,
          icon: 'Target',
          behavior: {
            kind: 'action',
            onPress: () => client.openPanel(TASKS_PANEL_ID, { workspaceId, location: 'explorer' }),
          },
        },
      });
    } catch {
      return;
    }
    return () => pill.remove();
  }, [agentId, client, goalLabel, workspaceId]);

  return null;
}
