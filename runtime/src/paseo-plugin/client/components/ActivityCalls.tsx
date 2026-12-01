import { useRef } from 'react';
import { View, type ScrollView as NativeScrollView } from 'react-native';
import { Icon, ScrollView, TextInput } from '@getpaseo/plugin/client/ui';
import type { ActivityAnchor, SkillLoad, ToolCall } from '../../shared/activity';
import {
  ACTIVITY_CALL_FILTERS,
  groupActivityCalls,
  type ActivityCallFilter,
  type ToolOccurrence,
} from '../activity-call-groups';
import { ActivityButton, ActivityStatus, ActivityText, statusLabel } from './ActivityCard';
import type { Theme } from './PanelChrome';

const CALLS_PER_GROUP = 6;

export const toolStatusTones = {
  running: 'running',
  success: 'success',
  failed: 'danger',
  cancelled: 'muted',
  unknown: 'muted',
} as const satisfies Record<ToolCall['status'], string>;

export type ActivityCallFilters = {
  search: string;
  status: ActivityCallFilter;
};

export type ActivityCallExpansion = {
  categories: ReadonlySet<ToolCall['kind']>;
  groups: ReadonlyMap<string, number>;
};

export const defaultCallExpansion: ActivityCallExpansion = {
  categories: new Set(['tool', 'shell']),
  groups: new Map(),
};

export function OpenSkillButton({
  theme,
  skill,
  onOpenSkill,
}: {
  theme: Theme;
  skill: SkillLoad;
  onOpenSkill: (skill: SkillLoad) => void;
}) {
  const label = 'Open skill in new tab';
  return (
    <ActivityButton theme={theme} label={label} onPress={() => onOpenSkill(skill)} compact>
      <Icon name="ArrowUpRight" size={11} color={theme.colors.accent} />
      <ActivityText theme={theme}>{label}</ActivityText>
    </ActivityButton>
  );
}

export function ShowInChatButton({
  theme,
  target,
  label,
  onShowInChat,
}: {
  theme: Theme;
  target?: ActivityAnchor;
  label: string;
  onShowInChat?: (target: ActivityAnchor) => void;
}) {
  if (!target || !onShowInChat) return null;
  const role = target.kind === 'tool' ? 'tool call' : 'message';
  return (
    <ActivityButton
      theme={theme}
      label={`Show in Chat, ${label}, ${role}`}
      onPress={() => onShowInChat(target)}
      compact
    >
      <ActivityText theme={theme}>Show in Chat</ActivityText>
    </ActivityButton>
  );
}

export function RecentCallFilters({
  theme,
  filters,
  onChange,
}: {
  theme: Theme;
  filters: ActivityCallFilters;
  onChange: (filters: ActivityCallFilters) => void;
}) {
  return (
    <View style={{ gap: 5 }}>
      <TextInput
        testID="ltcook-activity-search"
        accessibilityLabel="Search recent calls"
        placeholder="Search recent calls"
        placeholderTextColor={theme.colors.foregroundMuted}
        value={filters.search}
        onChangeText={(search) => onChange({ ...filters, search })}
        style={{
          color: theme.colors.foreground,
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 4,
          paddingVertical: 5,
          paddingHorizontal: 7,
          fontSize: 12,
          minWidth: 0,
        }}
      />
      <View
        accessibilityLabel="Call status filter"
        style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 4 }}
      >
        {ACTIVITY_CALL_FILTERS.map(({ value, label }) => (
          <ActivityButton
            key={value}
            theme={theme}
            label={label}
            selected={filters.status === value}
            onPress={() => onChange({ ...filters, status: value })}
            compact
          >
            <ActivityText theme={theme}>{label}</ActivityText>
          </ActivityButton>
        ))}
      </View>
    </View>
  );
}

type CallActions = {
  onOpenToolCall?: (call: ToolCall, target: ToolOccurrence) => void;
  onShowInChat?: (target: ActivityAnchor) => void;
  onOpenSkill?: (skill: SkillLoad) => void;
};

function CallRow({
  theme,
  call,
  groupName,
  index,
  count,
  selectedCall,
  onOpenToolCall,
  onShowInChat,
  onOpenSkill,
}: CallActions & {
  theme: Theme;
  call: ToolCall;
  groupName: string;
  index: number;
  count: number;
  selectedCall: ToolOccurrence | null;
}) {
  const time = new Date(call.startedAt).toLocaleTimeString();
  const label = count === 1 ? groupName : `${groupName} ${index + 1} of ${count}`;
  const preview = call.preview || call.description;
  const target = call.target;
  const toolTarget = target?.kind === 'tool' ? { ...target, kind: target.kind } : undefined;
  const selected = Boolean(
    toolTarget &&
    selectedCall?.epoch === toolTarget.epoch &&
    selectedCall.position === toolTarget.position &&
    selectedCall.id === toolTarget.id &&
    selectedCall.turnId === toolTarget.turnId,
  );
  const skill =
    call.skillId && call.skillDocumentAvailable && target
      ? { id: call.skillId, name: call.skillId, loadedAt: target.at, occurrences: [target] }
      : undefined;
  return (
    <View
      testID="ltcook-activity-call"
      style={{ gap: 3, borderTopWidth: 1, borderTopColor: theme.colors.border, paddingVertical: 5 }}
    >
      <View
        accessible
        accessibilityLabel={`${call.name} call, ${statusLabel(call.status)}, ${time}`}
        style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 5 }}
      >
        <ActivityStatus
          theme={theme}
          label={statusLabel(call.status)}
          tone={toolStatusTones[call.status]}
        />
        <ActivityText theme={theme} tone="muted">
          {time}
          {call.durationMs !== undefined && ` · ${call.durationMs.toLocaleString()} ms`}
        </ActivityText>
      </View>
      {preview && (
        <ActivityText theme={theme} tone="muted" lines={1}>
          {preview}
        </ActivityText>
      )}
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 4 }}>
        {onOpenToolCall && toolTarget && (
          <ActivityButton
            theme={theme}
            label={`Open Tool Call, ${groupName} ${index + 1} at ${time}`}
            selected={selected}
            onPress={() => onOpenToolCall(call, toolTarget)}
            compact
          >
            <ActivityText theme={theme}>Open Details</ActivityText>
          </ActivityButton>
        )}
        <ShowInChatButton
          theme={theme}
          target={target}
          label={`${label} at ${time}`}
          onShowInChat={onShowInChat}
        />
        {onOpenSkill && skill && (
          <OpenSkillButton theme={theme} skill={skill} onOpenSkill={onOpenSkill} />
        )}
      </View>
    </View>
  );
}

export function ActivityCalls({
  theme,
  calls,
  filters,
  expansion,
  onExpansion,
  selectedCall,
  initialScrollOffset,
  onScrollOffset,
  ...actions
}: CallActions & {
  theme: Theme;
  calls: readonly ToolCall[] | null;
  filters: ActivityCallFilters;
  expansion: ActivityCallExpansion;
  onExpansion: (expansion: ActivityCallExpansion) => void;
  selectedCall: ToolOccurrence | null;
  initialScrollOffset: number;
  onScrollOffset: (offset: number) => void;
}) {
  const scroll = useRef<NativeScrollView>(null);
  const restoreOffset = useRef(initialScrollOffset);
  const filtered = Boolean(filters.search.trim() || filters.status !== 'all');
  const categories = groupActivityCalls(calls ?? [], filters);
  function toggleCategory(kind: ToolCall['kind']) {
    const categories = new Set(expansion.categories);
    if (!categories.delete(kind)) categories.add(kind);
    onExpansion({ ...expansion, categories });
  }

  function setGroupLimit(key: string, limit: number) {
    const groups = new Map(expansion.groups);
    if (limit) groups.set(key, limit);
    else groups.delete(key);
    onExpansion({ ...expansion, groups });
  }

  const content = categories.map(({ kind, label, count, failedCount, groups }) => {
    const open = expansion.categories.has(kind);
    const summary = calls ? `${count} · ${failedCount} failed` : 'Unavailable';
    return (
      <View key={kind} testID={`ltcook-activity-category-${kind}`} style={{ minWidth: 0, gap: 4 }}>
        <ActivityButton
          theme={theme}
          label={`${label}, ${summary}`}
          expanded={open}
          onPress={() => toggleCategory(kind)}
        >
          <Icon
            name={open ? 'ChevronDown' : 'ChevronRight'}
            size={11}
            color={theme.colors.foregroundMuted}
          />
          <ActivityText theme={theme} strong>
            {label}
          </ActivityText>
          <ActivityText theme={theme} tone={failedCount ? 'danger' : 'muted'}>
            {summary}
          </ActivityText>
        </ActivityButton>
        {open && calls && (
          <View style={{ gap: 4, paddingLeft: 6 }}>
            {groups.length === 0 && (
              <ActivityText theme={theme} tone="muted">
                {filtered ? 'No matching calls.' : 'No observed calls.'}
              </ActivityText>
            )}
            {groups.map((group) => {
              const limit = expansion.groups.get(group.key) ?? 0;
              const groupOpen = limit > 0;
              const runningCount = group.calls.filter(({ status }) => status === 'running').length;
              const groupLabel = [
                group.name,
                `${group.count} ${group.count === 1 ? 'call' : 'calls'}`,
                runningCount ? `${runningCount} running` : undefined,
                group.failedCount ? `${group.failedCount} failed` : undefined,
              ]
                .filter(Boolean)
                .join(', ');
              return (
                <View
                  key={group.key}
                  testID="ltcook-activity-call-group"
                  style={{ minWidth: 0, gap: 3 }}
                >
                  <ActivityButton
                    theme={theme}
                    label={groupLabel}
                    expanded={groupOpen}
                    onPress={() => setGroupLimit(group.key, groupOpen ? 0 : CALLS_PER_GROUP)}
                  >
                    <Icon
                      name={groupOpen ? 'ChevronDown' : 'ChevronRight'}
                      size={10}
                      color={theme.colors.foregroundMuted}
                    />
                    <ActivityText theme={theme} strong>
                      {group.name}
                    </ActivityText>
                    <ActivityText theme={theme} tone={group.failedCount ? 'danger' : 'muted'}>
                      {group.count} · {group.failedCount} failed
                    </ActivityText>
                  </ActivityButton>
                  {groupOpen && (
                    <View style={{ gap: 2, paddingLeft: 6 }}>
                      {group.calls.slice(0, limit).map((call, index) => (
                        <CallRow
                          key={JSON.stringify([
                            call.id,
                            call.target?.epoch,
                            call.target?.position,
                            call.startedAt,
                          ])}
                          theme={theme}
                          call={call}
                          groupName={group.name}
                          index={index}
                          count={group.count}
                          selectedCall={selectedCall}
                          {...actions}
                        />
                      ))}
                      {group.calls.length > limit && (
                        <View style={{ alignSelf: 'flex-start' }}>
                          <ActivityButton
                            theme={theme}
                            label={`Show more ${group.name} calls`}
                            onPress={() => setGroupLimit(group.key, limit + CALLS_PER_GROUP)}
                            compact
                          >
                            <ActivityText theme={theme}>Show more</ActivityText>
                          </ActivityButton>
                        </View>
                      )}
                    </View>
                  )}
                </View>
              );
            })}
          </View>
        )}
      </View>
    );
  });
  return (
    <ScrollView
      ref={scroll}
      testID="ltcook-activity-call-scroll"
      style={{ maxHeight: 300 }}
      contentContainerStyle={{ gap: 5 }}
      nestedScrollEnabled
      scrollEventThrottle={32}
      onScroll={(event) => {
        if (!restoreOffset.current) onScrollOffset(event.nativeEvent.contentOffset.y);
      }}
      onContentSizeChange={() => {
        const y = restoreOffset.current;
        if (y <= 0) return;
        restoreOffset.current = 0;
        scroll.current?.scrollTo({ y, animated: false });
      }}
    >
      {content}
    </ScrollView>
  );
}
