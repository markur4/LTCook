import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { AppState, View, type ScrollView as NativeScrollView } from 'react-native';
import {
  useAgent,
  useHosts,
  useRpc,
  useSubscription,
  useWorkspace,
  type PluginWorkspacePanelProps,
  type PluginClientContext,
} from '@getpaseo/plugin/client';
import { Icon, ScrollView, Select, useToast } from '@getpaseo/plugin/client/ui';
import {
  activityArchiveSubagentsRpc,
  activityCancelTeamChangeRpc,
  activityChangeTeamRpc,
  activitySubscription,
  type ActivityAnchor,
  type ActivitySnapshot,
  type AgentActivity,
  type SkillLoad,
  type SubagentLifecycleStatus,
  type ToolCall,
} from '../../shared/activity';
import { catalogSnapshotRpc } from '../../shared/catalog';
import {
  catalogCategorySchema,
  type CatalogCategory,
  type CatalogSnapshot,
} from '@ltcook/inspection-contracts/catalog';
import type { ReviewWorktree } from '../../shared/session-worktrees';
import {
  ActivityButton,
  ActivityStatus,
  ActivityText,
  statusLabel,
} from '../components/ActivityCard';
import {
  ActivityAgentCard,
  defaultAgentView,
  type ActivityAgentView,
  type ActivityAgentViewUpdate,
} from '../components/ActivityAgentCard';
import { ActivityServices } from '../components/ActivityServices';
import { WorkspaceInstructionAudit } from '../components/InstructionAudit';
import { auditSourceNavigation } from '../audit-source-navigation';
import type { Theme } from '../components/PanelChrome';
import {
  AGENT_EVALS_PANEL_ID,
  TASKS_PANEL_ID,
  useFocusedAgent,
  useSessionTeam,
} from '../explorer-panels';
import { useTeamCatalog } from '../use-team-catalog';
import { WorkflowStatus } from './WorkflowStatus';
import { openSkillDocument } from './SkillDocument';
import { openRepositoryQuery } from './RepositoryQuery';
import { openToolCall, timelineReveal } from './ToolCallDetails';
import type { ToolOccurrence } from '../activity-call-groups';
import { CATALOG_SCREEN, catalogCategorySummary } from './Catalog';

type ActivityPanelProps = PluginWorkspacePanelProps & {
  client: Pick<PluginClientContext, 'composers' | 'openPanel' | 'openScreen'>;
  focusedChatAgentId?: string | null;
  workspaceView: ActivityWorkspaceView;
  reviewWorktreeContext?: {
    agentId: string;
    worktree?: ReviewWorktree;
    status?: string;
  };
};

type ActivityWorkspaceView = {
  selectedAgentId?: string;
  detailFocus?: { agentId: string; seen: boolean };
  agentViews: ReadonlyMap<string, ActivityAgentView>;
  callScrollByAgent: Map<string, number>;
  sidebarScrollOffset?: number;
  returnScrollOffset?: number;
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

function AgentCatalogSummary({
  agentId,
  theme,
  onOpen,
}: {
  agentId: string;
  theme: Theme;
  onOpen: (agentId: string, category?: CatalogCategory) => void;
}) {
  const request = useRpc(catalogSnapshotRpc);
  const [snapshot, setSnapshot] = useState<CatalogSnapshot | null>();

  useEffect(() => {
    let active = true;
    setSnapshot(undefined);
    void request({ scope: { kind: 'agent', agentId } }).then(
      (next) => {
        if (!active) return;
        const matches =
          next.scope.kind === 'agent' &&
          next.scope.agentId === agentId &&
          (!next.session || next.session.agentId === agentId);
        setSnapshot(matches ? next : null);
      },
      () => {
        if (active) setSnapshot(null);
      },
    );
    return () => {
      active = false;
    };
  }, [agentId, request]);

  const summaries = catalogCategorySchema.options.map((category) => ({
    category,
    label: statusLabel(category),
    summary: snapshot ? catalogCategorySummary(snapshot, category) : undefined,
  }));
  const incomplete = snapshot && summaries.some(({ summary }) => summary?.status !== 'Complete');
  return (
    <>
      <Section
        theme={theme}
        title="Agent Catalog"
        trailing={
          <ActivityButton
            theme={theme}
            label={`Open Catalog for agent ${agentId}`}
            onPress={() => onOpen(agentId)}
            compact
          >
            <Icon name="Library" size={12} color={theme.colors.foregroundMuted} />
            <ActivityText theme={theme}>Open Catalog</ActivityText>
          </ActivityButton>
        }
      />
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 4 }}>
        {summaries.map(({ category, label, summary }) => (
          <ActivityButton
            key={category}
            theme={theme}
            label={`Open ${label} Catalog for agent ${agentId}.${summary ? ` ${summary.count} discovered. ${summary.status} coverage.` : ''}`}
            onPress={() => onOpen(agentId, category)}
            compact
          >
            <ActivityText theme={theme}>{label}</ActivityText>
            <ActivityText theme={theme} tone="muted">
              {summary
                ? `${summary.count} · ${summary.status}`
                : snapshot === null
                  ? 'Unknown'
                  : '…'}
            </ActivityText>
          </ActivityButton>
        ))}
      </View>
      {snapshot === null && (
        <ActivityStatus theme={theme} label="Catalog counts unavailable" tone="warning" />
      )}
      {incomplete && (
        <ActivityStatus theme={theme} label="Catalog discovery incomplete" tone="warning" />
      )}
    </>
  );
}

function ObservedActivity(
  props: ActivityPanelProps & {
    selectedAgentId: string;
    selectedWorkspaceId: string;
  },
) {
  const { selectedAgentId, selectedWorkspaceId, theme, navigation, host, client } = props;
  const { workspaceView } = props;
  const toast = useToast();
  const catalogSelection = useAgent(selectedAgentId, ({ cwd, model, currentModeId, status }) =>
    JSON.stringify([cwd, model, currentModeId, status]),
  );
  const nativeStatus = useAgent(selectedAgentId, ({ status }) => status);
  const [teamRefresh, setTeamRefresh] = useState(0);
  const teamState = useSessionTeam(selectedAgentId, nativeStatus, teamRefresh);
  const team = teamState?.context;
  const teamBinding = team?.teamBinding;
  const teamChange = teamBinding?.change;
  const changingTeam =
    teamChange && ['queued', 'applying', 'recovering'].includes(teamChange.state);
  const [teamDetails, setTeamDetails] = useState(false);
  const [sendingTeamChange, setSendingTeamChange] = useState(false);
  const [teamChangeError, setTeamChangeError] = useState<string>();
  const changeTeam = useRpc(activityChangeTeamRpc);
  const cancelTeamChange = useRpc(activityCancelTeamChangeRpc);
  const teamCatalog = useTeamCatalog(teamBinding?.provider.supported === true);

  async function submitTeamChange(value: string) {
    if (!teamBinding || sendingTeamChange) return;
    const requestId =
      globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    setSendingTeamChange(true);
    setTeamChangeError(undefined);
    try {
      await changeTeam({
        nativeAgentId: selectedAgentId,
        expectedRevision: teamBinding.revision,
        requestId,
        targetTeam: value === 'none' ? { kind: 'none' } : { kind: 'team', teamId: value },
      });
    } catch (failure) {
      setTeamChangeError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSendingTeamChange(false);
      setTeamRefresh((revision) => revision + 1);
    }
  }
  async function cancelQueuedTeamChange() {
    if (!teamChange || !teamBinding || sendingTeamChange) return;
    setSendingTeamChange(true);
    setTeamChangeError(undefined);
    try {
      await cancelTeamChange({
        nativeAgentId: selectedAgentId,
        expectedRevision: teamBinding.revision,
        requestId: teamChange.requestId,
      });
    } catch (failure) {
      setTeamChangeError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSendingTeamChange(false);
      setTeamRefresh((revision) => revision + 1);
    }
  }
  const teamMembers = new Map(
    (team?.members ?? []).flatMap((member) =>
      member.agentId ? [[member.agentId, member] as const] : [],
    ),
  );
  const [agentViews, setAgentViews] = useState(workspaceView.agentViews);
  const [snapshot, setSnapshot] = useState<ActivitySnapshot>();
  const archiveSubagents = useRpc(activityArchiveSubagentsRpc);
  const archivePending = useRef(false);
  const [archiving, setArchiving] = useState(false);
  const [archiveResult, setArchiveResult] = useState<SubagentLifecycleStatus[]>();
  const context = props.reviewWorktreeContext;
  const selection = context?.agentId === selectedAgentId ? context : undefined;
  useLayoutEffect(() => {
    // The previous observer pauses its history searches while unmounting.
    setAgentViews(workspaceView.agentViews);
  }, [workspaceView]);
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
    ? (agentId: string) => {
        workspaceView.detailFocus = undefined;
        navigation.openAgent({ agentId, serverId: host.id });
      }
    : undefined;

  const revealTimelineItem = timelineReveal(navigation);
  const showInChat = revealTimelineItem
    ? (agentId: string, target: ActivityAnchor) => {
        workspaceView.detailFocus = undefined;
        void revealTimelineItem({ serverId: host.id, agentId, target }).catch(() =>
          toast.error('This occurrence could not be found in chat.'),
        );
      }
    : undefined;

  function openCatalog(agentId: string, category?: CatalogCategory) {
    try {
      client.openScreen({
        screenId: CATALOG_SCREEN,
        params: {
          scope: JSON.stringify({ kind: 'agent', agentId }),
          ...(category ? { category } : {}),
        },
      });
    } catch {
      toast.error('Could not open Catalog.');
    }
  }

  function openSkill(agentId: string, workspaceId: string, skill: SkillLoad) {
    try {
      openSkillDocument(client, host.id, workspaceId, agentId, skill);
    } catch {
      toast.error('Could not open the skill document.');
    }
  }

  const changeAgentView = useCallback(
    (agentId: string, selected: boolean, update: ActivityAgentViewUpdate) => {
      const current = workspaceView.agentViews.get(agentId) ?? defaultAgentView(selected);
      const view = update(current);
      if (view === current) return;
      workspaceView.agentViews = new Map(workspaceView.agentViews).set(agentId, view);
      setAgentViews(workspaceView.agentViews);
    },
    [workspaceView],
  );

  function agentCardProps(agent: AgentActivity, selected = false) {
    const workspaceId = agent.workspaceId ?? (selected ? selectedWorkspaceId : undefined);
    const nativeAddress = agent.canOpenConversation && workspaceId;
    const view = agentViews.get(agent.id) ?? defaultAgentView(selected);
    const scrollKey = JSON.stringify([agent.id, view.scope]);
    return {
      theme,
      agent,
      selected,
      teamMember: teamMembers.get(agent.id),
      currentTask: team?.work.find(({ agentId }) => agentId === agent.id)?.title,
      view,
      historyWorkspaceId:
        !unavailable && agent.canOpenConversation && agent.tools !== null
          ? agent.workspaceId
          : undefined,
      scrollOffset: workspaceView.callScrollByAgent.get(scrollKey) ?? 0,
      onScrollOffset: (offset: number) => {
        workspaceView.callScrollByAgent.set(scrollKey, Math.max(0, offset));
      },
      onChangeAgentView: changeAgentView,
      onShowInChat:
        !unavailable && agent.canOpenConversation && showInChat
          ? (target: ActivityAnchor) => showInChat(agent.id, target)
          : undefined,
      onOpenSkill:
        !unavailable && nativeAddress
          ? (skill: SkillLoad) => openSkill(agent.id, nativeAddress, skill)
          : undefined,
      onOpenToolCall:
        !unavailable && nativeAddress
          ? (call: ToolCall, target: ToolOccurrence) => {
              const previous = workspaceView.detailFocus;
              const previousScroll = workspaceView.returnScrollOffset;
              if (nativeAddress !== selectedWorkspaceId) {
                workspaceView.returnScrollOffset = workspaceView.sidebarScrollOffset;
              }
              if (props.focusedChatAgentId === undefined && workspaceId === selectedWorkspaceId) {
                workspaceView.detailFocus = {
                  agentId: agent.id,
                  seen: agent.id === selectedAgentId,
                };
              }
              try {
                openToolCall(client, host.id, nativeAddress, agent.id, target, call);
                changeAgentView(agent.id, selected, (current) => ({
                  ...current,
                  selectedCall: { target, firstPosition: call.firstPosition },
                }));
              } catch {
                workspaceView.detailFocus = previous;
                workspaceView.returnScrollOffset = previousScroll;
                toast.error('Could not open the Tool Call tab.');
              }
            }
          : undefined,
    };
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
      <View testID="ltcook-activity-team" style={{ gap: 5 }}>
        <Section theme={theme} title="Team" />
        {teamBinding?.provider.supported && team ? (
          <Select
            title="Team"
            icon="Users"
            value={teamBinding.applied.kind === 'team' ? teamBinding.applied.teamId : 'none'}
            options={[
              {
                value: 'none',
                label: 'No Team',
                description: 'No Team instructions, roles or automation',
              },
              ...teamCatalog.teams
                .filter(({ status }) => status === 'installed')
                .map(({ teamId, name, description }) => ({
                  value: teamId,
                  label: name,
                  description,
                })),
              ...(team.teamId &&
              team.teamName &&
              !teamCatalog.teams.some(({ teamId }) => teamId === team.teamId)
                ? [{ value: team.teamId, label: team.teamName }]
                : []),
            ]}
            disabled={sendingTeamChange || Boolean(changingTeam || teamChange?.awaitingRelease)}
            onValueChange={({ value }) => submitTeamChange(value)}
          />
        ) : (
          <ActivityText theme={theme} strong>
            {team?.teamName ??
              (teamState?.error ? 'Team unavailable' : teamState ? 'No Team' : 'Loading Team…')}
          </ActivityText>
        )}
        {teamBinding && !teamBinding.provider.supported && (
          <ActivityText theme={theme} tone="muted">
            {teamBinding.provider.reason}
          </ActivityText>
        )}
        {teamChangeError && (
          <ActivityText theme={theme} tone="warning">
            {teamChangeError}
          </ActivityText>
        )}
        {changingTeam && (
          <ActivityText theme={theme} tone="muted">
            {teamChange.state === 'queued'
              ? 'Queued'
              : teamChange.state === 'applying'
                ? 'Applying'
                : 'Restoring'}{' '}
            ·{' '}
            {teamChange.targetTeam.kind === 'none'
              ? 'No Team'
              : (teamCatalog.teams.find(
                  ({ teamId }) =>
                    teamChange.targetTeam.kind === 'team' &&
                    teamId === teamChange.targetTeam.teamId,
                )?.name ?? teamChange.targetTeam.teamId)}
          </ActivityText>
        )}
        {teamChange?.blockers.map(({ reason, passId, taskId, agentId }) => (
          <ActivityText
            key={JSON.stringify([reason, passId, taskId, agentId])}
            theme={theme}
            tone="warning"
          >
            {reason}
          </ActivityText>
        ))}
        {teamChange?.awaitingRelease && !changingTeam && !teamChange.blockers.length && (
          <ActivityText theme={theme} tone="muted">
            Waiting for Paseo to release queued messages
          </ActivityText>
        )}
        {teamChange?.blockers.some(({ passId, taskId }) => passId || taskId) && (
          <ActivityButton
            theme={theme}
            label="Open Tasks"
            onPress={() =>
              client.openPanel(TASKS_PANEL_ID, {
                workspaceId: selectedWorkspaceId,
                location: 'explorer',
              })
            }
          >
            <ActivityText theme={theme}>Open Tasks</ActivityText>
          </ActivityButton>
        )}
        {teamChange?.state === 'queued' && (
          <ActivityButton
            theme={theme}
            label="Cancel queued Team change"
            onPress={cancelQueuedTeamChange}
          >
            <ActivityText theme={theme}>Cancel change</ActivityText>
          </ActivityButton>
        )}
        {teamState?.error && (
          <ActivityText theme={theme} tone="warning">
            {teamState.error}
          </ActivityText>
        )}
        {team && openConversation && team.ownerAgentId !== selectedAgentId && (
          <ActivityButton
            theme={theme}
            label="Open Team’s owning conversation"
            onPress={() => openConversation?.(team.ownerAgentId)}
          >
            <ActivityText theme={theme}>Open owning conversation</ActivityText>
          </ActivityButton>
        )}
        {team && (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 5 }}>
            {(team.teamId || team.members.some(({ binding }) => binding?.state === 'closed')) && (
              <ActivityButton
                theme={theme}
                label="Team details"
                expanded={teamDetails}
                onPress={() => setTeamDetails((value) => !value)}
              >
                <ActivityText theme={theme}>Team details</ActivityText>
              </ActivityButton>
            )}
            <ActivityButton
              theme={theme}
              label="Open Agent Evals"
              onPress={() =>
                client.openPanel(AGENT_EVALS_PANEL_ID, {
                  workspaceId: selectedWorkspaceId,
                  location: 'explorer',
                })
              }
            >
              <ActivityText theme={theme}>Agent Evals</ActivityText>
            </ActivityButton>
          </View>
        )}
        {team && teamDetails && (
          <View style={{ gap: 4 }}>
            {team.blockers.map((blocker) => (
              <ActivityText key={blocker} theme={theme} tone="warning">
                {blocker}
              </ActivityText>
            ))}
            {team.review && (
              <ActivityText theme={theme}>
                {team.review.mode === 'independent' ? 'Independent review' : 'Self-review'}{' '}
                {team.review.required ? 'required by default' : 'available'}
              </ActivityText>
            )}
            {Object.entries(team.routing ?? {}).map(([operation, key]) => (
              <ActivityText key={operation} theme={theme}>
                {operation} → {team.members.find((member) => member.key === key)?.name ?? key}
              </ActivityText>
            ))}
            {team.members
              .filter(({ agentId }) => agentId === null)
              .map((member) => (
                <ActivityText key={member.key} theme={theme}>
                  {member.name} · {member.lifetime}
                  {member.readOnly ? ' · Read-only' : ''}
                </ActivityText>
              ))}
            {openConversation &&
              team.members.flatMap(({ agentId, name, binding }) =>
                agentId && binding?.state === 'closed'
                  ? [
                      <ActivityButton
                        key={agentId}
                        theme={theme}
                        label={`Open archived ${name} conversation`}
                        onPress={() => openConversation(agentId)}
                      >
                        <ActivityText theme={theme}>{name} · Archived</ActivityText>
                      </ActivityButton>,
                    ]
                  : [],
              )}
            {team.rules.length > 0 && (
              <ActivityButton
                theme={theme}
                label="Inspect Team guidance in Catalog"
                onPress={() => openCatalog(team.ownerAgentId)}
              >
                <ActivityText theme={theme}>Inspect Team guidance in Catalog</ActivityText>
              </ActivityButton>
            )}
          </View>
        )}
      </View>
      <WorkflowStatus
        agentId={selectedAgentId}
        surface="activity"
        theme={theme}
        client={client}
        hostId={host.id}
        workspaceId={selectedWorkspaceId}
        navigation={navigation}
      />
      <AgentCatalogSummary
        key={catalogSelection}
        agentId={selectedAgentId}
        theme={theme}
        onOpen={openCatalog}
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
          <View testID="ltcook-activity-recent" style={{ gap: 5 }}>
            <Section theme={theme} title="Agent" />
            <ActivityAgentCard {...agentCardProps(snapshot.agent, true)} />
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
            {(['persistent', 'temporary', 'native'] as const).map((group) => {
              const agents =
                subagents?.filter((agent) => {
                  const lifetime = lifecycle.get(agent.id)?.lifetime;
                  const category =
                    teamMembers.get(agent.id)?.lifetime ??
                    (lifetime === 'persistent' ? 'persistent' : lifetime ? 'temporary' : 'native');
                  return category === group;
                }) ?? [];
              if (!agents.length) return null;
              return (
                <View key={group} style={{ gap: 4 }}>
                  {group !== 'native' && (
                    <ActivityText theme={theme} strong>
                      {group === 'persistent' ? 'Persistent' : 'Temporary'}
                    </ActivityText>
                  )}
                  {agents.map((agent) => {
                    const managed = agent.canOpenConversation ? lifecycle.get(agent.id) : undefined;
                    return (
                      <View
                        key={agent.id}
                        style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 4 }}
                      >
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <ActivityAgentCard
                            {...agentCardProps(agent)}
                            lifecycle={managed}
                            onArchive={
                              managed?.canArchive && !archiving && !unavailable
                                ? () => void archive(agent.id)
                                : undefined
                            }
                            onOpenConversation={!unavailable ? openConversation : undefined}
                          />
                        </View>
                        {agent.canOpenConversation && !unavailable && (
                          <ActivityButton
                            theme={theme}
                            label={`Open Catalog for subagent ${agent.id}`}
                            onPress={() => openCatalog(agent.id)}
                            compact
                          >
                            <Icon name="Library" size={14} color={theme.colors.foregroundMuted} />
                          </ActivityButton>
                        )}
                      </View>
                    );
                  })}
                </View>
              );
            })}
            {subagents?.some((agent) => !agent.canOpenConversation) && (
              <ActivityText theme={theme} tone="muted">
                Catalog is available for subagents with a Paseo agent session.
              </ActivityText>
            )}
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
          </View>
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

function FocusedActivity(props: ActivityPanelProps & { selectedAgentId?: string }) {
  const selectedAgentId = props.selectedAgentId;
  if (!selectedAgentId) {
    return (
      <ActivityText theme={props.theme} tone="muted">
        Select an agent to view conversation activity.
      </ActivityText>
    );
  }
  const review = props.reviewWorktreeContext;
  const worktree = review?.agentId === selectedAgentId ? review.worktree : undefined;
  return (
    <ObservedActivity
      {...props}
      key={JSON.stringify([
        props.host.id,
        props.workspaceId,
        selectedAgentId,
        worktree?.identity,
        worktree?.path,
      ])}
      selectedAgentId={selectedAgentId}
      selectedWorkspaceId={props.workspaceId}
    />
  );
}

export function createActivityPanel(client: ActivityPanelProps['client']) {
  const workspaces = new Map<string, ActivityWorkspaceView>();

  function WorkspaceActivityPanel(props: Omit<ActivityPanelProps, 'client' | 'workspaceView'>) {
    const key = JSON.stringify([props.host.id, props.workspaceId]);
    return <CachedActivityPanel key={key} {...props} cacheKey={key} />;
  }

  function CachedActivityPanel({
    cacheKey,
    ...props
  }: Omit<ActivityPanelProps, 'client' | 'workspaceView'> & { cacheKey: string }) {
    const [workspaceView] = useState<ActivityWorkspaceView>(
      () => workspaces.get(cacheKey) ?? { agentViews: new Map(), callScrollByAgent: new Map() },
    );
    useEffect(() => {
      workspaces.set(cacheKey, workspaceView);
    }, [cacheKey, workspaceView]);
    return <ActivityPanel {...props} client={client} workspaceView={workspaceView} />;
  }

  return WorkspaceActivityPanel;
}

function ActivityPanel(props: ActivityPanelProps) {
  const [foreground, setForeground] = useState(isForeground);
  const [container, setContainer] = useState<View | null>(null);
  const [inViewport, setInViewport] = useState(false);
  const { workspaceView } = props;
  // > Resolve the same selected native session for the Audit and conversation sections.
  const fallbackAgent = useFocusedAgent(props.client, props.host.id);
  const fallbackWorkspaceId = useAgent(fallbackAgent ?? '', (agent) => agent.workspaceId);
  const fallbackId = fallbackWorkspaceId === props.workspaceId ? fallbackAgent?.id : undefined;
  const detailFocus = workspaceView.detailFocus;
  const nativeChatId =
    props.focusedChatAgentId === undefined
      ? fallbackId === detailFocus?.agentId
        ? undefined
        : fallbackId
      : (props.focusedChatAgentId ?? undefined);
  const selectedAgentId = nativeChatId ?? workspaceView.selectedAgentId;
  const selectedAgentWorkspaceId =
    useAgent(selectedAgentId ?? '', (agent) => agent.workspaceId) ?? undefined;
  const sidebar = useRef<NativeScrollView | null>(null);
  const sidebarSize = useRef({ viewport: 0, content: 0 });
  const pendingSidebarOffset = useRef(0);
  const appliedSidebarOffset = useRef<number | undefined>(undefined);
  const trackSidebar = useCallback(
    (view: NativeScrollView | null) => {
      sidebar.current = view;
      if (!view) return;
      sidebarSize.current = { viewport: 0, content: 0 };
      appliedSidebarOffset.current = undefined;
      pendingSidebarOffset.current =
        workspaceView.returnScrollOffset ?? workspaceView.sidebarScrollOffset ?? 0;
    },
    [workspaceView],
  );
  function restoreSidebarScroll() {
    const { viewport, content } = sidebarSize.current;
    const y = pendingSidebarOffset.current;
    const available = content - viewport;
    if (y > 0 && viewport > 0 && available > 0) {
      const restored = Math.min(y, available);
      if (restored === y) {
        workspaceView.returnScrollOffset = undefined;
        workspaceView.sidebarScrollOffset = y;
        pendingSidebarOffset.current = 0;
      }
      appliedSidebarOffset.current = restored;
      sidebar.current?.scrollTo({ y: restored, animated: false });
    }
  }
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
    if (detailFocus && fallbackId) {
      if (fallbackId === detailFocus.agentId) detailFocus.seen = true;
      else if (detailFocus.seen || fallbackId !== workspaceView.selectedAgentId) {
        workspaceView.detailFocus = undefined;
      }
    }
    if (nativeChatId) workspaceView.selectedAgentId = nativeChatId;
  }, [detailFocus, fallbackId, nativeChatId, workspaceView]);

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
            ref={trackSidebar}
            testID="ltcook-activity-sidebar-scroll"
            style={{ flex: 1, backgroundColor: props.theme.colors.surface0 }}
            contentContainerStyle={{ padding: 10, gap: 5 }}
            scrollEventThrottle={32}
            onLayout={({ nativeEvent }) => {
              sidebarSize.current.viewport = nativeEvent.layout.height;
              restoreSidebarScroll();
            }}
            onContentSizeChange={(_width, height) => {
              sidebarSize.current.content = height;
              restoreSidebarScroll();
            }}
            onScroll={({ nativeEvent }) => {
              const y = Math.max(0, nativeEvent.contentOffset.y);
              const applied = appliedSidebarOffset.current;
              if (applied !== undefined && Math.abs(y - applied) > 2) {
                pendingSidebarOffset.current = 0;
                appliedSidebarOffset.current = undefined;
                workspaceView.returnScrollOffset = undefined;
              }
              if (!pendingSidebarOffset.current || y > 0) workspaceView.sidebarScrollOffset = y;
            }}
          >
            <Section theme={props.theme} title="Workspace Services" />
            <WorkspaceInstructionAudit
              key={JSON.stringify([
                props.host.id,
                props.workspaceId,
                selectedAgentId,
                selectedAgentWorkspaceId,
              ])}
              theme={props.theme}
              workspaceId={props.workspaceId}
              workspaceLabel={workspaceLabel || 'this workspace'}
              selectedAgentId={selectedAgentId}
              selectedAgentWorkspaceId={selectedAgentWorkspaceId}
              openFile={auditSourceNavigation(props)}
              openScreen={(input) => props.client.openScreen(input)}
            />
            <FocusedActivity {...props} selectedAgentId={selectedAgentId} />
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
