import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AppState, View } from 'react-native';
import {
  useAgent,
  useHosts,
  useRpc,
  useSubscription,
  useWorkspace,
  type PluginWorkspacePanelProps,
  type PluginClientContext,
} from '@getpaseo/plugin/client';
import { ScrollView, useToast } from '@getpaseo/plugin/client/ui';
import {
  activityArchiveSubagentsRpc,
  activitySubscription,
  type ActivityAnchor,
  type ActivitySnapshot,
  type AgentActivity,
  type SkillLoad,
  type SubagentLifecycleStatus,
} from '../../shared/activity';
import type { ReviewWorktree } from '../../shared/session-worktrees';
import { ActivityButton, ActivityStatus, ActivityText } from '../components/ActivityCard';
import { ActivityAgentCard } from '../components/ActivityAgentCard';
import { ActivityServices, BugHunterActivity } from '../components/ActivityServices';
import { WorkspaceServices } from '../components/WorkspaceServices';
import { WorkspaceInstructionAudit } from '../components/InstructionAudit';
import { auditSourceNavigation } from '../audit-source-navigation';
import type { Theme } from '../components/PanelChrome';
import { useFocusedAgent } from '../explorer-panels';
import { openSkillDocument } from './SkillDocument';
import { openRepositoryQuery } from './RepositoryQuery';
import { BUG_HUNTER_PANEL_ID } from './BugHunter';
import { CATALOG_SCREEN } from './Catalog';

type ActivityPanelProps = PluginWorkspacePanelProps & {
  client: Pick<PluginClientContext, 'composers' | 'openPanel' | 'openScreen'>;
  reviewWorktreeContext?: {
    agentId: string;
    worktree?: ReviewWorktree;
    status?: string;
  };
};

type ActivityNavigation = NonNullable<PluginWorkspacePanelProps['navigation']> & {
  revealTimelineItem?: (input: {
    serverId: string;
    agentId: string;
    target: ActivityAnchor;
  }) => Promise<void>;
};

type ViewportObserver = new (
  report: (entries: readonly { isIntersecting: boolean; intersectionRatio: number }[]) => void,
) => { observe(element: View): void; disconnect(): void };

const isForeground = () =>
  AppState.currentState !== 'inactive' && AppState.currentState !== 'background';

function Section({
  theme,
  title,
  trailing,
}: {
  theme: Theme;
  title: string;
  trailing?: ReactNode;
}) {
  return (
    <View
      accessibilityRole="header"
      style={{
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
        paddingTop: 6,
        gap: 5,
      }}
    >
      <ActivityText theme={theme} size={12} strong>
        {title}
      </ActivityText>
      {trailing}
    </View>
  );
}

function ObservedActivity(
  props: ActivityPanelProps & {
    selectedAgentId: string;
    selectedWorkspaceId: string;
    openBugHunter: () => void;
  },
) {
  const { selectedAgentId, selectedWorkspaceId, theme, navigation, host, client, openBugHunter } =
    props;
  const toast = useToast();
  const [snapshot, setSnapshot] = useState<ActivitySnapshot>();
  const archiveSubagents = useRpc(activityArchiveSubagentsRpc);
  const archivePending = useRef(false);
  const [archiving, setArchiving] = useState(false);
  const [archiveResult, setArchiveResult] = useState<SubagentLifecycleStatus[]>();
  const context = props.reviewWorktreeContext;
  const selection = context?.agentId === selectedAgentId ? context : undefined;
  const stream = useSubscription(
    activitySubscription,
    { agentId: selectedAgentId, reviewWorktree: selection?.worktree },
    (next) => {
      if (next.selectedAgentId !== selectedAgentId || next.agent.id !== selectedAgentId) return;
      setSnapshot((current) => (!current || next.revision > current.revision ? next : current));
    },
  );
  const unavailable = stream.status === 'closed' || stream.status === 'error';
  const subagents = snapshot?.subagents
    ?.slice()
    .sort(
      (a, b) =>
        Number(b.status === 'running') - Number(a.status === 'running') ||
        b.updatedAt - a.updatedAt ||
        a.id.localeCompare(b.id),
    );
  const runningCount = subagents?.filter((agent) => agent.status === 'running').length ?? 0;
  const lifecycle = new Map(
    snapshot?.subagentLifecycle?.members.map((member) => [member.agentId, member]),
  );
  const eligible = [...lifecycle.values()].some((member) => member.canArchiveInBulk);
  const displayedNativeIds = new Set(
    subagents?.filter((agent) => agent.canOpenConversation).map((agent) => agent.id),
  );
  const unavailableMembers = [...lifecycle.values()].filter(
    (member) => (member.blocker || member.canArchive) && !displayedNativeIds.has(member.agentId),
  );
  const completedArchives = archiveResult?.filter(({ state }) => state === 'archived').length ?? 0;
  const unresolvedArchives = (archiveResult?.length ?? 0) - completedArchives;
  const archiveMessage = archiveResult?.length
    ? [
        `${completedArchives} archived`,
        unresolvedArchives ? `${unresolvedArchives} unresolved` : undefined,
      ]
        .filter(Boolean)
        .join(' · ')
    : 'No eligible subagents';

  async function archive(agentId?: string) {
    if (unavailable || archivePending.current) return;
    archivePending.current = true;
    setArchiving(true);
    setArchiveResult(undefined);
    try {
      const result = await archiveSubagents({
        parentAgentId: selectedAgentId,
        workspaceId: selectedWorkspaceId,
        ...(agentId ? { agentIds: [agentId] } : {}),
      });
      setArchiveResult(result.members);
    } catch {
      toast.error('Could not confirm archival. Refresh Activity before trying again.');
    } finally {
      archivePending.current = false;
      setArchiving(false);
    }
  }

  const openConversation = navigation
    ? (agentId: string) => navigation.openAgent({ agentId, serverId: host.id })
    : undefined;

  const revealTimelineItem = (navigation as ActivityNavigation | undefined)?.revealTimelineItem;
  const showInChat = revealTimelineItem
    ? (agentId: string, target: ActivityAnchor) => {
        void revealTimelineItem({ serverId: host.id, agentId, target }).catch(() =>
          toast.error('This occurrence could not be found in chat.'),
        );
      }
    : undefined;

  function openSkill(agent: AgentActivity, workspaceId: string | undefined, skill: SkillLoad) {
    try {
      if (!workspaceId) throw new Error('Workspace unavailable');
      openSkillDocument(client, host.id, workspaceId, agent.id, skill);
    } catch {
      toast.error('Could not open the skill document.');
    }
  }

  function queryRepository(worktree: NonNullable<ActivitySnapshot['rag']['worktree']>) {
    try {
      openRepositoryQuery(client, host.id, selectedWorkspaceId, selectedAgentId, {
        identity: worktree.id,
        path: worktree.path,
        reviewWorktree: selection?.worktree,
      });
    } catch {
      toast.error('Could not open the repository query tab.');
    }
  }

  const ragWorktree = snapshot?.rag.worktree;
  const reviewPath = selection?.worktree?.path;
  const canQueryReview =
    !selection?.status &&
    (!selection?.worktree ||
      (selection.worktree.path === ragWorktree?.path &&
        selection.worktree.identity === ragWorktree?.id));
  return (
    <>
      <BugHunterActivity
        theme={theme}
        agentId={selectedAgentId}
        scan={unavailable ? undefined : snapshot?.bugScan}
        onOpen={openBugHunter}
      />
      {!snapshot ? (
        <ActivityText theme={theme} tone={unavailable ? 'warning' : 'muted'}>
          {unavailable ? 'Activity is unavailable.' : 'Loading activity…'}
        </ActivityText>
      ) : (
        <>
          {unavailable && (
            <ActivityStatus theme={theme} label="Activity snapshot is stale" tone="warning" />
          )}
          {selection?.status && (
            <ActivityStatus theme={theme} label={selection.status} tone="warning" />
          )}
          {reviewPath && (
            <ActivityText theme={theme} tone="muted">
              Review checkout · {reviewPath}
            </ActivityText>
          )}
          <ActivityServices
            theme={theme}
            rag={snapshot.rag}
            lastHandoff={snapshot.lastHandoff}
            agentWorktree={snapshot.agent.worktree?.path}
            onQueryRepo={
              ragWorktree && !unavailable && canQueryReview
                ? () => queryRepository(ragWorktree)
                : undefined
            }
          />
          <Section theme={theme} title="Agent Catalog" />
          <View style={{ alignSelf: 'flex-start' }}>
            <ActivityButton
              theme={theme}
              label={`Open Catalog for agent ${selectedAgentId}`}
              onPress={() =>
                client.openScreen({
                  screenId: CATALOG_SCREEN,
                  params: {
                    scope: JSON.stringify({ kind: 'agent', agentId: selectedAgentId }),
                  },
                })
              }
              compact
            >
              <ActivityText theme={theme}>Tools · Instructions · Skills</ActivityText>
            </ActivityButton>
          </View>
          <Section theme={theme} title="Agent" />
          <ActivityAgentCard
            theme={theme}
            agent={snapshot.agent}
            selected
            onShowInChat={showInChat && ((target) => showInChat(snapshot.agent.id, target))}
            onOpenSkill={(skill) => openSkill(snapshot.agent, selectedWorkspaceId, skill)}
          />
          <Section
            theme={theme}
            title={subagents ? `Subagents ${subagents.length}` : 'Subagents'}
            trailing={
              subagents?.length ? (
                <ActivityStatus
                  theme={theme}
                  label={`${runningCount} running`}
                  tone={runningCount ? 'running' : 'muted'}
                />
              ) : undefined
            }
          />
          {eligible && !archiving && !unavailable && (
            <View style={{ alignSelf: 'flex-start' }}>
              <ActivityButton
                theme={theme}
                label="Archive eligible subagents"
                onPress={() => void archive()}
                compact
              >
                <ActivityText theme={theme}>Archive eligible</ActivityText>
              </ActivityButton>
            </View>
          )}
          {archiving && (
            <ActivityText theme={theme} tone="muted">
              Archiving…
            </ActivityText>
          )}
          {archiveResult && (
            <ActivityText theme={theme} tone="muted">
              {archiveMessage}
            </ActivityText>
          )}
          {subagents?.map((agent) => {
            const managed = agent.canOpenConversation ? lifecycle.get(agent.id) : undefined;
            return (
              <ActivityAgentCard
                key={agent.id}
                theme={theme}
                agent={agent}
                lifecycle={managed}
                onArchive={
                  managed?.canArchive && !archiving && !unavailable
                    ? () => void archive(agent.id)
                    : undefined
                }
                onOpenConversation={openConversation}
                onShowInChat={showInChat && ((target) => showInChat(agent.id, target))}
                onOpenSkill={
                  agent.canOpenConversation
                    ? (skill) => openSkill(agent, agent.worktree?.id, skill)
                    : undefined
                }
              />
            );
          })}
          {unavailableMembers.map((member) => (
            <View key={member.agentId} style={{ gap: 4 }}>
              {member.blocker && (
                <ActivityText theme={theme} tone="warning">
                  {member.name ?? member.agentId}. {member.blocker}
                </ActivityText>
              )}
              {member.canArchive && !archiving && !unavailable && (
                <View style={{ alignSelf: 'flex-start' }}>
                  <ActivityButton
                    theme={theme}
                    label={`Retry archive ${member.name ?? member.agentId}`}
                    onPress={() => void archive(member.agentId)}
                    compact
                  >
                    <ActivityText theme={theme}>Retry archive</ActivityText>
                  </ActivityButton>
                </View>
              )}
            </View>
          ))}
          {!subagents?.length && (
            <ActivityText theme={theme} tone="muted">
              {subagents ? 'No direct subagents.' : 'Subagent telemetry unavailable.'}
            </ActivityText>
          )}
          <View
            style={{
              borderTopWidth: 1,
              borderTopColor: theme.colors.border,
              marginTop: 6,
              paddingTop: 6,
            }}
          >
            <ActivityText theme={theme} tone="muted" size={10}>
              {snapshot.activityScopeLabel}
            </ActivityText>
          </View>
        </>
      )}
    </>
  );
}

function FocusedActivity(props: ActivityPanelProps) {
  const toast = useToast();
  const focused = useFocusedAgent(props.client, props.host.id);
  const workspaceId = useAgent(focused ?? '', (agent) => agent.workspaceId);
  function openBugHunter() {
    try {
      props.client.openPanel(BUG_HUNTER_PANEL_ID, {
        workspaceId: props.workspaceId,
        location: 'workspace',
      });
    } catch {
      toast.error('Could not open BugHunter.');
    }
  }

  if (!focused || workspaceId !== props.workspaceId) {
    return (
      <>
        <BugHunterActivity theme={props.theme} onOpen={openBugHunter} />
        <ActivityText theme={props.theme} tone="muted">
          Select an agent to view conversation activity.
        </ActivityText>
      </>
    );
  }
  return (
    <ObservedActivity
      {...props}
      key={JSON.stringify([
        props.host.id,
        focused.id,
        props.reviewWorktreeContext?.worktree?.identity,
        props.reviewWorktreeContext?.worktree?.path,
      ])}
      selectedAgentId={focused.id}
      selectedWorkspaceId={workspaceId}
      openBugHunter={openBugHunter}
    />
  );
}

export function ActivityPanel(props: ActivityPanelProps) {
  const [foreground, setForeground] = useState(isForeground);
  const [container, setContainer] = useState<View | null>(null);
  const [inViewport, setInViewport] = useState(false);
  const workspaceLabel = useWorkspace(
    props.workspaceId,
    (workspace) => workspace.title ?? workspace.name,
  );
  const hostStatus = useHosts().find((host) => host.serverId === props.host.id)?.status;
  const Observer =
    props.layout.platform === 'web'
      ? (globalThis as { IntersectionObserver?: ViewportObserver }).IntersectionObserver
      : undefined;

  useEffect(() => {
    const subscription = AppState.addEventListener('change', () => setForeground(isForeground()));
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    if (!Observer || !container) return;
    // Paseo retains hidden Explorer tabs. Observe this panel's own web view across those changes.
    const observer = new Observer(([entry]) => {
      setInViewport(Boolean(entry?.isIntersecting && entry.intersectionRatio > 0));
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [Observer, container]);

  return (
    <View ref={setContainer} style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
      {foreground &&
        (!Observer || inViewport) &&
        (hostStatus === 'online' ? (
          <ScrollView
            style={{ flex: 1, backgroundColor: props.theme.colors.surface0 }}
            contentContainerStyle={{ padding: 10, gap: 5 }}
          >
            <Section theme={props.theme} title="Services" />
            <WorkspaceServices theme={props.theme} />
            <WorkspaceInstructionAudit
              key={JSON.stringify([props.host.id, props.workspaceId])}
              theme={props.theme}
              workspaceId={props.workspaceId}
              workspaceLabel={workspaceLabel || 'this workspace'}
              collapsible
              openFile={auditSourceNavigation(props)}
              openScreen={(input) => props.client.openScreen(input)}
            />
            <FocusedActivity {...props} />
          </ScrollView>
        ) : (
          <View style={{ padding: 10 }}>
            <ActivityText theme={props.theme} tone="muted">
              Connecting to the Activity host…
            </ActivityText>
          </View>
        ))}
    </View>
  );
}
