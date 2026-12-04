import { useCallback, type ReactNode } from 'react';
import { View } from 'react-native';
import { Icon } from '@getpaseo/plugin/client/ui';
import type {
  ActivityAnchor,
  AgentActivity,
  SessionTeamContext,
  SkillLoad,
  SubagentLifecycleStatus,
  ToolCall,
} from '../../shared/activity';
import {
  ActivityButton,
  ActivityCard,
  ActivityField,
  ActivityStatus,
  ActivityText,
  contextDescription,
  contextObservation,
  statusLabel,
} from './ActivityCard';
import {
  ActivityCalls,
  OpenSkillButton,
  RecentCallFilters,
  ShowInChatButton,
  defaultCallExpansion,
  type ActivityCallExpansion,
  type ActivityCallFilters,
} from './ActivityCalls';
import type { ActivityCallIdentity, ToolOccurrence } from '../activity-call-groups';
import {
  defaultActivityHistory,
  pauseActivitySearch,
  type ActivityHistoryState,
  type ActivityScope,
} from '../activity-history-state';
import { ActivityHistory } from './ActivityHistory';
import type { Theme } from './PanelChrome';

const RECENT_LIMIT = 5;

const agentTones = {
  running: 'running',
  finished: 'success',
  waiting: 'warning',
  failed: 'danger',
  idle: 'muted',
  unknown: 'muted',
} as const satisfies Record<AgentActivity['status'], string>;

function orderSkills(loads: SkillLoad[]) {
  const latest = new Map<string, SkillLoad>();
  for (const load of loads) {
    if ((latest.get(load.id)?.loadedAt ?? -1) <= load.loadedAt) latest.set(load.id, load);
  }
  return [...latest.values()].sort((a, b) => b.loadedAt - a.loadedAt || a.id.localeCompare(b.id));
}

function ActivityChips<T>({
  theme,
  label,
  items,
  expanded,
  onToggle,
  empty,
  renderItem,
}: {
  theme: Theme;
  label: string;
  items: T[] | null;
  expanded: boolean;
  onToggle: () => void;
  empty: string;
  renderItem: (item: T) => ReactNode;
}) {
  const limit = RECENT_LIMIT;
  const older = Math.max(0, (items?.length ?? 0) - limit);
  return (
    <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 6 }}>
      <View style={{ width: 38, paddingTop: 4 }}>
        <ActivityText theme={theme} tone="muted">
          {label}
        </ActivityText>
      </View>
      <View style={{ flex: 1, minWidth: 0, flexDirection: 'row', flexWrap: 'wrap', gap: 4 }}>
        {items?.length ? (
          items.slice(0, limit).map(renderItem)
        ) : (
          <ActivityText theme={theme} tone="muted">
            {items ? empty : 'Unavailable'}
          </ActivityText>
        )}
        {older > 0 && (
          <ActivityButton
            theme={theme}
            label={`${expanded ? 'Hide' : 'Show'} ${older} older ${label.toLowerCase()}`}
            expanded={expanded}
            onPress={onToggle}
          >
            <ActivityText theme={theme} tone="muted">
              ...
            </ActivityText>
          </ActivityButton>
        )}
        {expanded && items?.slice(limit).map(renderItem)}
      </View>
    </View>
  );
}

function ItemPreview({
  theme,
  name,
  description,
  preview,
  status,
  tone,
  actions,
  children,
  onClose,
}: {
  theme: Theme;
  name: string;
  description?: string;
  preview?: string;
  status: string;
  tone: 'success';
  actions?: ReactNode;
  children: ReactNode;
  onClose: () => void;
}) {
  return (
    <View
      style={{
        backgroundColor: theme.colors.surface0,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 5,
        padding: 7,
        gap: 5,
      }}
    >
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 5 }}>
        <View
          style={{
            flex: 1,
            minWidth: 0,
            flexDirection: 'row',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: 5,
          }}
        >
          <ActivityText theme={theme} strong>
            {name}
          </ActivityText>
          {actions}
        </View>
        <ActivityStatus theme={theme} label={status} tone={tone} />
        <ActivityButton theme={theme} label={`Close ${name} preview`} onPress={onClose}>
          <Icon name="X" size={11} color={theme.colors.foregroundMuted} />
        </ActivityButton>
      </View>
      {description && <ActivityText theme={theme}>{description}</ActivityText>}
      {preview && (
        <ActivityText theme={theme} tone="muted">
          {preview}
        </ActivityText>
      )}
      {children}
    </View>
  );
}

const lifetimeLabels: Record<SubagentLifecycleStatus['lifetime'], string> = {
  persistent: 'Persistent',
  'one-shot': 'One-shot',
  reusable: 'Reusable',
};

const lifecycleLabels: Partial<Record<SubagentLifecycleStatus['state'], string>> = {
  blocked: 'Archive blocked',
  archiving: 'Archiving',
  archived: 'Archived',
  external: 'Changed in Paseo',
  uncertain: 'Archive outcome uncertain',
};

export type ActivityAgentView = {
  open: boolean;
  moreSkills: boolean;
  skillId: string | null;
  selectedCall: ActivityCallIdentity | null;
  scope: ActivityScope;
  history: ActivityHistoryState;
  historyExpansion: ActivityCallExpansion;
  calls: ActivityCallExpansion;
  filters: ActivityCallFilters;
};

export function defaultAgentView(selected: boolean): ActivityAgentView {
  return {
    open: selected,
    moreSkills: false,
    skillId: null,
    selectedCall: null,
    scope: 'recent',
    history: defaultActivityHistory,
    historyExpansion: defaultCallExpansion,
    calls: defaultCallExpansion,
    filters: { search: '', status: 'all' },
  };
}

export type ActivityAgentViewUpdate = (view: ActivityAgentView) => ActivityAgentView;

export function ActivityAgentCard({
  theme,
  agent,
  selected = false,
  teamMember,
  currentTask,
  view,
  onChangeAgentView,
  historyWorkspaceId,
  scrollOffset,
  onScrollOffset,
  onOpenToolCall,
  lifecycle,
  onArchive,
  onOpenConversation,
  onShowInChat,
  onOpenSkill,
}: {
  theme: Theme;
  agent: AgentActivity;
  selected?: boolean;
  teamMember?: SessionTeamContext['members'][number];
  currentTask?: string;
  view: ActivityAgentView;
  onChangeAgentView: (agentId: string, selected: boolean, update: ActivityAgentViewUpdate) => void;
  historyWorkspaceId?: string;
  scrollOffset: number;
  onScrollOffset: (offset: number) => void;
  onOpenToolCall?: (call: ToolCall, target: ToolOccurrence) => void;
  lifecycle?: SubagentLifecycleStatus;
  onArchive?: () => void;
  onOpenConversation?: (agentId: string) => void;
  onShowInChat?: (target: ActivityAnchor) => void;
  onOpenSkill?: (skill: SkillLoad) => void;
}) {
  const changeView = useCallback(
    (update: ActivityAgentViewUpdate) => onChangeAgentView(agent.id, selected, update),
    [agent.id, selected, onChangeAgentView],
  );
  const changeHistory = useCallback(
    (update: (history: ActivityHistoryState) => ActivityHistoryState) => {
      changeView((current) => {
        if (!current.open || current.scope !== 'history') return current;
        const history = update(current.history);
        return history === current.history ? current : { ...current, history };
      });
    },
    [changeView],
  );
  function changeScope(scope: ActivityScope) {
    changeView((current) => {
      if (current.scope === scope) return current;
      const history = pauseActivitySearch(current.history);
      if (scope === 'history' && agent.tools && agent.timelineEpoch && !history.browse.epoch) {
        return {
          ...current,
          scope,
          history: {
            ...history,
            browse: { ...history.browse, epoch: agent.timelineEpoch, calls: agent.tools },
          },
        };
      }
      return { ...current, scope, history };
    });
  }
  const { open, moreSkills, skillId } = view;
  const skills = orderSkills(agent.skills ?? []);
  const skill = skills
    .slice(0, moreSkills ? undefined : RECENT_LIMIT)
    .find(({ id }) => id === skillId);
  const worktree = agent.worktree?.name ?? 'Worktree unavailable';
  const running = agent.tools?.filter(({ status }) => status === 'running').length ?? 0;
  const toolCount = agent.tools
    ? [`${running} running`, `${agent.tools.length - running} recent`]
    : ['Calls unavailable'];
  const skillCount = agent.skills
    ? `${skills.length} ${skills.length === 1 ? 'skill' : 'skills'}`
    : 'Skills unavailable';

  const roles = teamMember?.roles;
  const lifetime = lifecycle && lifetimeLabels[lifecycle.lifetime];
  const lifecycleStatus = lifecycle && lifecycleLabels[lifecycle.state];
  const action =
    lifecycle?.state === 'uncertain' || lifecycle?.state === 'blocked'
      ? 'Retry archive'
      : 'Archive';

  return (
    <View testID={`ltcook-activity-agent-${agent.id}`}>
      <ActivityCard
        theme={theme}
        title={agent.name}
        icon={selected ? 'Bot' : 'BotMessageSquare'}
        status={statusLabel(agent.status)}
        statusTone={agentTones[agent.status]}
        context={agent.context}
        contextLabel="Agent context"
        selected={selected}
        open={open}
        onToggle={() =>
          changeView((current) => ({
            ...current,
            open: !current.open,
            history: current.open ? pauseActivitySearch(current.history) : current.history,
          }))
        }
        onOpenConversation={
          !selected && agent.canOpenConversation && onOpenConversation
            ? () => onOpenConversation(agent.id)
            : undefined
        }
        summaryLabel={[
          ...(roles ?? []),
          currentTask,
          worktree,
          ...toolCount,
          skillCount,
          lifetime,
          lifecycleStatus,
        ]
          .filter(Boolean)
          .join(', ')}
        summary={
          <>
            {roles?.length ? (
              <ActivityText theme={theme} tone="muted">
                {roles.join(', ')}
              </ActivityText>
            ) : null}
            {currentTask && <ActivityText theme={theme}>{currentTask}</ActivityText>}
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <Icon name="GitBranch" size={10} color={theme.colors.foregroundMuted} />
              <ActivityText theme={theme} tone="muted" size={10} lines={1}>
                {worktree}
              </ActivityText>
            </View>
            {lifetime && (
              <ActivityText theme={theme} tone={lifecycleStatus ? 'warning' : 'muted'} size={10}>
                {lifecycleStatus ? `${lifetime} · ${lifecycleStatus}` : lifetime}
              </ActivityText>
            )}
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', columnGap: 5 }}>
              {toolCount.map((label, index) => (
                <ActivityText
                  key={label}
                  theme={theme}
                  tone={agent.tools ? (index === 0 ? 'running' : 'recent') : 'muted'}
                  size={10}
                >
                  {label}
                </ActivityText>
              ))}
              <ActivityText theme={theme} tone="muted" size={10}>
                {skillCount}
              </ActivityText>
            </View>
          </>
        }
      >
        {teamMember && (
          <ActivityText theme={theme} tone="muted">
            Permissions · {teamMember.readOnly ? 'Read-only' : 'Eligible for writes'}
          </ActivityText>
        )}
        {teamMember?.binding && (
          <ActivityText theme={theme} tone="muted">
            Native binding · {teamMember.binding.state}
          </ActivityText>
        )}
        {(lifecycle?.blocker ?? teamMember?.binding?.blocker) && (
          <ActivityText theme={theme} tone="warning">
            {lifecycle?.blocker ?? teamMember?.binding?.blocker}
          </ActivityText>
        )}
        {onArchive && (
          <View style={{ alignSelf: 'flex-start' }}>
            <ActivityButton
              theme={theme}
              label={`${action} ${agent.name}`}
              onPress={onArchive}
              compact
            >
              <ActivityText theme={theme}>{action}</ActivityText>
            </ActivityButton>
          </View>
        )}
        {agent.task && (
          <ActivityText theme={theme} tone="muted">
            {agent.task}
          </ActivityText>
        )}
        <View
          testID="ltcook-activity-scope"
          accessibilityLabel="Activity scope"
          style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 4 }}
        >
          <ActivityButton
            theme={theme}
            label="Recent"
            selected={view.scope === 'recent'}
            onPress={() => changeScope('recent')}
            compact
          >
            <ActivityText theme={theme}>Recent</ActivityText>
          </ActivityButton>
          <ActivityButton
            theme={theme}
            label="Session History"
            selected={view.scope === 'history'}
            disabled={!historyWorkspaceId}
            onPress={() => changeScope('history')}
            compact
          >
            <ActivityText theme={theme}>Session History</ActivityText>
          </ActivityButton>
        </View>
        {view.scope === 'history' ? (
          historyWorkspaceId && agent.tools ? (
            <ActivityHistory
              key={historyWorkspaceId}
              theme={theme}
              workspaceId={historyWorkspaceId}
              agentId={agent.id}
              epoch={agent.timelineEpoch}
              recent={agent.tools}
              state={view.history}
              onChange={changeHistory}
              expansion={view.historyExpansion}
              onExpansion={(historyExpansion) =>
                changeView((current) => ({ ...current, historyExpansion }))
              }
              selectedCall={view.selectedCall}
              scrollOffset={scrollOffset}
              onScrollOffset={onScrollOffset}
              onOpenToolCall={onOpenToolCall}
              onShowInChat={onShowInChat}
              onOpenSkill={onOpenSkill}
            />
          ) : (
            <ActivityText theme={theme} tone="muted">
              Session History unavailable.
            </ActivityText>
          )
        ) : (
          <>
            {agent.tools && (
              <RecentCallFilters
                theme={theme}
                filters={view.filters}
                onChange={(filters) => changeView((current) => ({ ...current, filters }))}
              />
            )}
            <ActivityCalls
              theme={theme}
              calls={agent.tools}
              filters={view.filters}
              expansion={view.calls}
              selectedCall={view.selectedCall}
              onExpansion={(calls) => changeView((current) => ({ ...current, calls }))}
              initialScrollOffset={scrollOffset}
              onScrollOffset={onScrollOffset}
              onOpenToolCall={onOpenToolCall}
              onShowInChat={onShowInChat}
              onOpenSkill={onOpenSkill}
            />
          </>
        )}
        <ActivityChips
          theme={theme}
          label="Skills"
          items={agent.skills === null ? null : skills}
          expanded={moreSkills}
          onToggle={() =>
            changeView((current) => ({
              ...current,
              moreSkills: !current.moreSkills,
              skillId: null,
            }))
          }
          empty="No observed skill loads"
          renderItem={(item) => (
            <ActivityButton
              key={item.id}
              theme={theme}
              label={`${item.name}, observed skill load`}
              expanded={skill === item}
              selected={skill === item}
              onPress={() =>
                changeView((current) => ({
                  ...current,
                  skillId: current.skillId === item.id ? null : item.id,
                }))
              }
            >
              <Icon name="BookOpen" size={10} color={theme.colors.foregroundMuted} />
              <ActivityText theme={theme}>{item.name}</ActivityText>
            </ActivityButton>
          )}
        />
        {skill && (
          <ItemPreview
            theme={theme}
            name={skill.name}
            description={skill.description}
            preview={skill.preview}
            status="Loaded"
            tone="success"
            actions={
              skill.documentAvailable &&
              onOpenSkill && (
                <OpenSkillButton theme={theme} skill={skill} onOpenSkill={onOpenSkill} />
              )
            }
            onClose={() => changeView((current) => ({ ...current, skillId: null }))}
          >
            {skill.occurrences.length === 0 && (
              <ActivityText theme={theme} tone="muted">
                Observed {new Date(skill.loadedAt).toLocaleString()}
              </ActivityText>
            )}
            {skill.occurrences.map((target, index) => {
              const time = new Date(target.at).toLocaleString();
              const occurrence =
                skill.occurrences.length === 1
                  ? skill.name
                  : `${skill.name} ${index + 1} of ${skill.occurrences.length}`;
              return (
                <View
                  key={JSON.stringify([target.epoch, target.position, target.kind, target.id])}
                  style={{ gap: 4, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center' }}
                >
                  <ActivityText theme={theme} tone="muted">
                    {skill.occurrences.length === 1
                      ? `Observed ${time}`
                      : `Use ${index + 1} · ${time}`}
                  </ActivityText>
                  <ShowInChatButton
                    theme={theme}
                    target={target}
                    label={`${occurrence} at ${time}`}
                    onShowInChat={onShowInChat}
                  />
                </View>
              );
            })}
          </ItemPreview>
        )}
        <View
          style={{ borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 6, gap: 5 }}
        >
          <ActivityField theme={theme} label="Context window">
            {contextDescription(agent.context)}
          </ActivityField>
          {agent.context && (
            <ActivityField theme={theme} label="Observed">
              {contextObservation(agent.context)}
            </ActivityField>
          )}
          <ActivityField theme={theme} label="Native working directory">
            {agent.worktree?.path ?? 'Unavailable'}
          </ActivityField>
        </View>
      </ActivityCard>
    </View>
  );
}
