import type { ReactNode } from 'react';
import { View } from 'react-native';
import { Icon } from '@getpaseo/plugin/client/ui';
import type {
  ActivityAnchor,
  AgentActivity,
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
import type { ToolOccurrence } from '../activity-call-groups';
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
  selectedCall: ToolOccurrence | null;
  calls: ActivityCallExpansion;
  filters: ActivityCallFilters;
};

export function defaultAgentView(selected: boolean): ActivityAgentView {
  return {
    open: selected,
    moreSkills: false,
    skillId: null,
    selectedCall: null,
    calls: defaultCallExpansion,
    filters: { search: '', status: 'all' },
  };
}

export function ActivityAgentCard({
  theme,
  agent,
  selected = false,
  view,
  onChangeView,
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
  view: ActivityAgentView;
  onChangeView: (view: ActivityAgentView) => void;
  scrollOffset: number;
  onScrollOffset: (offset: number) => void;
  onOpenToolCall?: (call: ToolCall, target: ToolOccurrence) => void;
  lifecycle?: SubagentLifecycleStatus;
  onArchive?: () => void;
  onOpenConversation?: (agentId: string) => void;
  onShowInChat?: (target: ActivityAnchor) => void;
  onOpenSkill?: (skill: SkillLoad) => void;
}) {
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
        onToggle={() => onChangeView({ ...view, open: !open })}
        onOpenConversation={
          !selected && agent.canOpenConversation && onOpenConversation
            ? () => onOpenConversation(agent.id)
            : undefined
        }
        summaryLabel={[worktree, ...toolCount, skillCount, lifetime, lifecycleStatus]
          .filter(Boolean)
          .join(', ')}
        summary={
          <>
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
        {lifecycle?.blocker && (
          <ActivityText theme={theme} tone="warning">
            {lifecycle.blocker}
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
        {agent.tools && (
          <RecentCallFilters
            theme={theme}
            filters={view.filters}
            onChange={(filters) => onChangeView({ ...view, filters })}
          />
        )}
        <ActivityCalls
          theme={theme}
          calls={agent.tools}
          filters={view.filters}
          expansion={view.calls}
          selectedCall={view.selectedCall}
          onExpansion={(calls) => onChangeView({ ...view, calls })}
          initialScrollOffset={scrollOffset}
          onScrollOffset={onScrollOffset}
          onOpenToolCall={onOpenToolCall}
          onShowInChat={onShowInChat}
          onOpenSkill={onOpenSkill}
        />
        <ActivityChips
          theme={theme}
          label="Skills"
          items={agent.skills === null ? null : skills}
          expanded={moreSkills}
          onToggle={() => onChangeView({ ...view, moreSkills: !moreSkills, skillId: null })}
          empty="No observed skill loads"
          renderItem={(item) => (
            <ActivityButton
              key={item.id}
              theme={theme}
              label={`${item.name}, observed skill load`}
              expanded={skill === item}
              selected={skill === item}
              onPress={() =>
                onChangeView({ ...view, skillId: skillId === item.id ? null : item.id })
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
            onClose={() => onChangeView({ ...view, skillId: null })}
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
