import { useEffect, useRef, useState } from 'react';
import { Text, View } from 'react-native';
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
  type CodexPermissions,
  type WorkflowControlCommand,
  type WorkflowControlState,
} from '../../shared/workflow';
import { TASKS_PANEL_ID } from '../explorer-panels';
import { useOpenWorkingFile, type OpenWorkingFile } from '../screens/WorkflowDocument';

export const workflowModeLabels = {
  chat: 'Chat',
  design: 'Design',
  plan: 'Plan',
  goal: 'Goal',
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

export const modeOptions = [
  { value: 'chat', label: 'Chat' },
  { value: 'design', label: 'Design' },
  { value: 'plan', label: 'Plan' },
  { value: 'goal', label: 'Goal' },
] as const;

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
    flush?: () => Promise<void>,
  ): Promise<boolean> {
    if (inFlight.current || stale || !snapshot) return false;
    inFlight.current = true;
    const sequence = streamSequence.current;
    setBusy(true);
    setError(undefined);
    try {
      if (flush) await flush();
      const confirmed = await request({ agentId, command });
      if (sequence === streamSequence.current) setSnapshot(confirmed);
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

type ModeComposerProps = PluginComposerItemProps & {
  client: Pick<PluginClientContext, 'addComposerPill' | 'openPanel'>;
  openFileAtRange?: OpenWorkingFile;
  flushWorkingFiles?: (agentId: string) => Promise<void>;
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
  workspaceId,
  client,
  theme,
  openFileAtRange,
  flushWorkingFiles,
}: ModeComposerProps & { agentId: string; workspaceId: string }) {
  const { agent } = useComposer();
  const state = useWorkflowState(agentId);
  const toast = useToast();
  const codex = agent.provider?.split('/')[0] === 'codex';
  const readPermissions = useRpc(codexPermissionsRpc);
  const [permissions, setPermissions] = useState<CodexPermissions>();
  const current = useRef(state);
  current.current = state;
  const snapshot = state.snapshot?.leaderAgentId === agentId ? state.snapshot : undefined;
  const mode = snapshot?.sessionMode.mode;
  const openWorking = useOpenWorkingFile(openFileAtRange, workspaceId);
  const opened = useRef<string | undefined>(undefined);
  const document = mode === 'chat' ? undefined : mode;
  const goalId = mode === 'goal' ? snapshot?.goal?.id : undefined;
  const planId = mode === 'goal' ? snapshot?.goal?.planId : snapshot?.workflow?.planId;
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
  modeButton.current = mode && {
    title: `LTCook Mode: ${workflowModeLabels[mode]}`,
    label: `LTCook Mode · ${workflowModeLabels[mode]}`,
    icon: 'Layers',
    disabled: state.busy || state.stale,
    behavior: {
      kind: 'menu',
      items: [
        ...modeOptions.map(
          ({ value, label }) =>
            ({
              kind: 'item',
              id: value,
              title: label,
              disabled: value === mode,
              behavior: {
                kind: 'action',
                onPress: async () => {
                  const active = current.current.snapshot;
                  if (active?.leaderAgentId !== agentId) return;
                  try {
                    await flushWorkingFiles?.(agentId);
                    await current.current.send({
                      type: 'mode.set',
                      mode: value,
                      expectedRevision: active.sessionMode.revision,
                    });
                  } catch (reason) {
                    toast.error(
                      reason instanceof Error
                        ? reason.message
                        : 'Resolve the current document draft before changing Mode.',
                    );
                  }
                },
              },
            }) as const,
        ),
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
                      setPermissions(await readPermissions({ agentId }));
                    } catch {
                      setPermissions({});
                    }
                  },
                },
              } as const,
            ]
          : []),
      ],
    },
  };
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
  }, [mode, state.busy, state.stale]);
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

  if (!snapshot?.nativeAccess || state.stale) return null;
  const { kind, reason } = snapshot.nativeAccess;
  const nativeReadOnly = agent.mode === 'read-only';
  const label =
    nativeReadOnly || kind === 'read-only'
      ? 'Read-only'
      : kind === 'full-access'
        ? 'Full Access'
        : 'Checkout write';
  const detail = nativeReadOnly ? 'Native Codex permissions are read-only' : reason;
  const observed = permissions?.observed;
  const requested = permissions?.turnRequest;
  return (
    <View>
      <Text style={{ color: theme.colors.foregroundMuted }}>
        {label} · {detail}
      </Text>
      {codex && permissions && (
        <Text style={{ color: theme.colors.foregroundMuted }}>
          {'Permission details from the last check\n'}
          {observed
            ? `Confirmed at thread ${observed.source} · policy ${observed.policy ?? 'unknown'} · reviewer ${observed.reviewer ?? 'unknown'} · sandbox ${observed.sandbox ?? 'unknown'} · profile ${observed.profile ?? 'unknown'}${observed.parentProfile ? ` · parent ${observed.parentProfile}` : ''}`
            : 'Confirmed native permissions are unknown.'}
          {requested &&
            `\nTurn request at check · policy ${requested.policy ?? 'unknown'} · reviewer ${requested.reviewer ?? 'unknown'} · profile ${requested.profile ?? 'unknown'}`}
        </Text>
      )}
    </View>
  );
}
