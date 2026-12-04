import {
  useAgent,
  type PluginClientContext,
  type PluginWorkspacePanelProps,
} from '@getpaseo/plugin/client';
import { useMemo, useState } from 'react';
import type { SessionTeamContext } from '../../shared/activity';
import { ScrollView } from 'react-native';
import { useTeamPanel } from '../use-team-panel';
import { useFocusedAgent, useSessionTeam } from '../explorer-panels';
import { Action, Label } from '../components/PanelChrome';
import { TaskBoard } from './TaskBoard';
import { WorkflowStatus } from './WorkflowStatus';

type TeamStatusProps = PluginWorkspacePanelProps & {
  client: Pick<PluginClientContext, 'composers' | 'openPanel'>;
};

export function TeamStatus(props: TeamStatusProps) {
  const focused = useFocusedAgent(props.client, props.host.id);
  const location = useAgent(focused ?? '', ({ workspaceId, status }) => ({ workspaceId, status }));
  const agentId = location?.workspaceId === props.workspaceId ? focused?.id : undefined;
  const lookup = useSessionTeam(agentId, location?.status);
  return (
    <Tasks
      {...props}
      key={lookup?.context?.sessionId}
      team={lookup?.context}
      error={lookup?.error}
    />
  );
}

function Tasks({
  theme,
  layout,
  host,
  workspaceId,
  navigation,
  client,
  team,
  error,
}: TeamStatusProps & { team?: SessionTeamContext | null; error?: string }) {
  const [taskId, setTaskId] = useState<string | null>(null);
  const task = useMemo(() => (taskId ? { kind: 'task' as const, taskId } : null), [taskId]);
  const panel = useTeamPanel(team?.sessionId, task, team?.ownerAgentId);
  const snapshot = panel.state?.status === 'ready' ? panel.state.value : null;
  const detail = panel.detail?.status === 'ready' ? panel.detail.value : undefined;
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: 16, gap: 12 }}
    >
      <Label theme={theme} heading>
        Tasks
      </Label>
      {!team && (
        <Label theme={theme} muted>
          {error ?? 'Open a managed LTCook conversation.'}
        </Label>
      )}
      {team && (
        <>
          <WorkflowStatus
            agentId={team.ownerAgentId}
            theme={theme}
            client={client}
            hostId={host.id}
            workspaceId={workspaceId}
            navigation={navigation}
            fallback={
              snapshot?.workflow
                ? { workflow: snapshot.workflow, sessionId: team.sessionId }
                : undefined
            }
          />
          {panel.state?.status === 'error' && <Label theme={theme}>{panel.state.message}</Label>}
          {panel.detail?.status === 'error' && <Label theme={theme}>{panel.detail.message}</Label>}
          <Action theme={theme} title="Refresh" onPress={() => void panel.refresh()} />
        </>
      )}
      {snapshot && (
        <TaskBoard
          theme={theme}
          snapshot={snapshot}
          compact={layout.compact}
          selectedTask={taskId}
          onTask={setTaskId}
          detail={detail}
        />
      )}
    </ScrollView>
  );
}
