import { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import {
  usePaseo,
  useRpc,
  useTabState,
  type PluginAgentPanelProps,
  type PluginClientContext,
} from '@getpaseo/plugin/client';
import { copyText, Markdown, ScrollView, useToast } from '@getpaseo/plugin/client/ui';
import { z } from 'zod';
import {
  ActivityAnchorSchema,
  activityToolCallRpc,
  type ActivityAnchor,
  type ToolCall,
  type ToolCallDetails as CallDetails,
  type ToolOutputCompressionDetails,
} from '../../shared/activity';
import type { ToolOccurrence } from '../activity-call-groups';
import {
  ActivityButton,
  ActivityField,
  ActivityStatus,
  statusLabel,
} from '../components/ActivityCard';
import { toolStatusTones } from '../components/ActivityCalls';

export const TOOL_CALL_PANEL_ID = 'activity-tool-call';

type ActivityNavigation = NonNullable<PluginAgentPanelProps['navigation']> & {
  revealTimelineItem?: (input: {
    serverId: string;
    agentId: string;
    target: ActivityAnchor;
  }) => Promise<void>;
};

export function timelineReveal(navigation: PluginAgentPanelProps['navigation']) {
  return (navigation as ActivityNavigation | undefined)?.revealTimelineItem;
}

const toolOccurrenceSchema = ActivityAnchorSchema.extend({ kind: z.literal('tool') });
const toolSelectionSchema = z.object({
  occurrence: toolOccurrenceSchema,
  startedAt: z.number().int().nonnegative().max(8_640_000_000_000_000),
  durationMs: z.number().nonnegative().optional(),
});
const savedSelectionSchema = toolSelectionSchema.nullable();
type ToolSelection = z.infer<typeof toolSelectionSchema>;
type Theme = PluginAgentPanelProps['theme'];
type CallSection = Extract<CallDetails, { kind: 'available' }>['sections'][number];

const pendingSelections = new Map<string, ToolSelection>();
const RUNNING_REFRESH_MS = 2_000;

function selectionKey(hostId: string, workspaceId: string, agentId: string): string {
  return JSON.stringify([hostId, workspaceId, agentId]);
}

export function openToolCall(
  client: Pick<PluginClientContext, 'openPanel'>,
  hostId: string,
  workspaceId: string,
  agentId: string,
  occurrence: ToolOccurrence,
  { startedAt, durationMs }: ToolCall,
) {
  const key = selectionKey(hostId, workspaceId, agentId);
  pendingSelections.set(key, {
    occurrence,
    startedAt,
    ...(durationMs === undefined ? {} : { durationMs }),
  });
  try {
    client.openPanel(TOOL_CALL_PANEL_ID, { workspaceId, agentId, location: 'workspace' });
  } catch (error) {
    pendingSelections.delete(key);
    throw error;
  }
}

export function clearPendingToolCalls(): void {
  pendingSelections.clear();
}

function fencedSection(text: string, language: string) {
  let longest = 2;
  for (const match of text.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
  const fence = '`'.repeat(longest + 1);
  return `${fence}${language}\n${text}\n${fence}`;
}

function ToolCallSection({
  theme,
  title,
  text,
  language,
  testID,
}: CallSection & { theme: Theme; testID?: string }) {
  const toast = useToast();
  return (
    <View testID={testID} style={{ gap: 5, minWidth: 0 }}>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <Text
          accessibilityRole="header"
          style={{ color: theme.colors.foreground, fontWeight: '600' }}
        >
          {title}
        </Text>
        <ActivityButton
          theme={theme}
          label={`Copy ${title}`}
          onPress={() => {
            void copyText(text).then(
              () => toast.show(`Copied ${title.toLowerCase()}.`),
              () => toast.error(`Could not copy ${title.toLowerCase()}.`),
            );
          }}
          compact
        >
          <Text style={{ color: theme.colors.foreground }}>Copy</Text>
        </ActivityButton>
      </View>
      <Markdown>{fencedSection(text, language)}</Markdown>
    </View>
  );
}

function CompressionDetails({
  theme,
  compression,
  recordedOutput,
}: {
  theme: Theme;
  compression: ToolOutputCompressionDetails;
  recordedOutput?: string;
}) {
  const { originalTokens, projectedTokens, metrics, omittedRanges, retention } = compression;
  const gross =
    originalTokens !== undefined && projectedTokens !== undefined
      ? originalTokens - projectedTokens
      : undefined;
  const ratio =
    originalTokens !== undefined && originalTokens > 0 && projectedTokens !== undefined
      ? projectedTokens / originalTokens
      : undefined;
  const extractorTokens = metrics?.cache === 'hit' ? 0 : metrics?.extractorTokens;
  const net =
    gross !== undefined && extractorTokens !== undefined ? gross - extractorTokens : undefined;
  const projectionTitle =
    compression.confirmation === 'confirmed'
      ? 'Confirmed model input'
      : compression.confirmation === 'committed'
        ? 'Committed projection'
        : 'Prepared projection';
  const rows = [
    ['Status', statusLabel(compression.status)],
    ['Reason', compression.reason],
    ['Original tokens (est.)', originalTokens?.toLocaleString()],
    ['Projected tokens (est.)', projectedTokens?.toLocaleString()],
    [
      'Size ratio',
      ratio?.toLocaleString(undefined, { style: 'percent', maximumFractionDigits: 1 }),
    ],
    ['Gross savings (est.)', gross === undefined ? undefined : `${gross.toLocaleString()} tokens`],
    ['Net savings (est.)', net === undefined ? undefined : `${net.toLocaleString()} tokens`],
    ['Extractor', metrics?.model],
    ['Reasoning', metrics && statusLabel(metrics.reasoning)],
    ['Extraction time', metrics && `${metrics.latencyMs.toLocaleString()} ms`],
    ['Cache', metrics && statusLabel(metrics.cache)],
    ['Extractor tokens', extractorTokens?.toLocaleString()],
    ['Extractor tokens avoided', metrics?.avoidedTokens?.toLocaleString()],
    ['Original retention', retention && statusLabel(retention)],
    [
      'Omitted lines',
      omittedRanges?.map(([start, end]) => (start === end ? start : `${start}–${end}`)).join(', '),
    ],
  ] as const;
  return (
    <View testID="ltcook-tool-call-compression" style={{ gap: 6, minWidth: 0 }}>
      <Text
        accessibilityRole="header"
        style={{ color: theme.colors.foreground, fontWeight: '600' }}
      >
        Output Compression
      </Text>
      {rows.map(([label, value]) =>
        value ? (
          <ActivityField key={label} theme={theme} label={label}>
            {value}
          </ActivityField>
        ) : null,
      )}
      {compression.originalText !== undefined && compression.originalText !== recordedOutput && (
        <ToolCallSection
          theme={theme}
          title="Available original"
          language="text"
          text={compression.originalText}
        />
      )}
      {compression.text !== undefined && (
        <ToolCallSection
          theme={theme}
          title={projectionTitle}
          language="text"
          text={compression.text}
        />
      )}
    </View>
  );
}

function SelectedToolCall({
  selection: { occurrence, startedAt, durationMs },
  params: { agentId },
  workspaceId,
  host,
  navigation,
  theme,
  revision,
}: PluginAgentPanelProps & { selection: ToolSelection }) {
  const read = useRpc(activityToolCallRpc);
  const paseo = usePaseo();
  const [details, setDetails] = useState<CallDetails>();
  const toast = useToast();
  const reveal = timelineReveal(navigation);
  const { epoch, position, id, at, turnId } = occurrence;

  useEffect(() => {
    let active = true;
    let readSequence = 0;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh(clear = false) {
      if (!active) return;
      clearTimeout(timer);
      const sequence = ++readSequence;
      if (clear) setDetails(undefined);
      try {
        const result = await read({
          workspaceId,
          agentId,
          occurrence: { kind: 'tool', epoch, position, id, at, turnId },
        });
        if (!active || sequence !== readSequence) return;
        setDetails(result);
        if (result.kind === 'available' && result.status === 'running') {
          timer = setTimeout(() => void refresh(), RUNNING_REFRESH_MS);
        }
      } catch {
        if (active && sequence === readSequence) setDetails({ kind: 'unavailable' });
      }
    }

    const unsubscribe = paseo.agents.ref(agentId).timeline.subscribe(({ event }) => {
      if (event.type === 'replacement' || event.type === 'subscription_restored') {
        void refresh(true);
      }
    });
    void unsubscribe.ready.then(
      () => refresh(),
      () => refresh(),
    );
    return () => {
      active = false;
      clearTimeout(timer);
      unsubscribe();
    };
  }, [agentId, at, epoch, id, paseo, position, read, revision, turnId, workspaceId]);

  if (!details || details.kind === 'unavailable') {
    return (
      <Text accessibilityLiveRegion="polite" style={{ color: theme.colors.foregroundMuted }}>
        {details ? 'Tool call is unavailable.' : 'Loading tool call…'}
      </Text>
    );
  }
  return (
    <>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <Text
          accessibilityRole="header"
          style={{ color: theme.colors.foreground, fontWeight: '600', fontSize: 18 }}
        >
          {details.name}
        </Text>
        <ActivityStatus
          theme={theme}
          label={statusLabel(details.status)}
          tone={toolStatusTones[details.status]}
        />
        {reveal && (
          <ActivityButton
            theme={theme}
            label="Show in Chat"
            onPress={() => {
              void reveal({ serverId: host.id, agentId, target: details.target }).catch(() =>
                toast.error('This occurrence could not be found in chat.'),
              );
            }}
          >
            <Text style={{ color: theme.colors.foreground }}>Show in Chat</Text>
          </ActivityButton>
        )}
      </View>
      <ActivityField theme={theme} label="Started">
        {new Date(startedAt).toLocaleString()}
      </ActivityField>
      {durationMs !== undefined && (
        <ActivityField theme={theme} label="Duration">
          {`${durationMs.toLocaleString()} ms`}
        </ActivityField>
      )}
      {details.cwd && (
        <ActivityField theme={theme} label="Working directory">
          {details.cwd}
        </ActivityField>
      )}
      {details.exitCode !== undefined && (
        <ActivityField theme={theme} label="Exit code">
          {details.exitCode}
        </ActivityField>
      )}
      {details.incomplete && (
        <Text style={{ color: theme.colors.statusWarning }}>Some call details are incomplete.</Text>
      )}
      {details.sections.length === 0 && !details.outputUnavailable && (
        <Text style={{ color: theme.colors.foregroundMuted }}>No recorded details.</Text>
      )}
      {details.sections.map((section) => (
        <ToolCallSection
          key={section.title}
          theme={theme}
          testID={section.title === 'Output' ? 'ltcook-tool-call-output' : undefined}
          {...section}
        />
      ))}
      {details.outputUnavailable && (
        <Text style={{ color: theme.colors.foregroundMuted }}>Output was not recorded.</Text>
      )}
      {details.compression && (
        <CompressionDetails
          theme={theme}
          compression={details.compression}
          recordedOutput={details.sections.find(({ title }) => title === 'Output')?.text}
        />
      )}
    </>
  );
}

export function ToolCallDetails(props: PluginAgentPanelProps) {
  const { host, workspaceId, params, theme, revision, tab } = props;
  const key = selectionKey(host.id, workspaceId, params.agentId);
  const [persisted, setPersisted] = useTabState(tab, savedSelectionSchema, null);
  const selection = pendingSelections.get(key) ?? persisted;

  useEffect(() => {
    const pending = pendingSelections.get(key);
    if (!pending) return;
    pendingSelections.delete(key);
    setPersisted(pending);
  }, [key, revision, setPersisted]);

  return (
    <ScrollView
      testID="ltcook-tool-call-details"
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: 16, gap: 10 }}
    >
      {selection ? (
        <SelectedToolCall key={JSON.stringify([key, selection])} {...props} selection={selection} />
      ) : (
        <Text style={{ color: theme.colors.foregroundMuted }}>
          Open a tool or shell call from Activity.
        </Text>
      )}
    </ScrollView>
  );
}
