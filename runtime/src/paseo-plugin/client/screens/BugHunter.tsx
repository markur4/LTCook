import { useRef, useState, type ElementRef } from 'react';
import { Linking, Text, View } from 'react-native';
import { useSubscription, type PluginScreenProps } from '@getpaseo/plugin/client';
import { Icon, ScrollView, useToast } from '@getpaseo/plugin/client/ui';
import { bugHunterSubscription, type BugHunterSnapshot as Snapshot } from '../../shared/bughunter';
import {
  ActivityButton,
  ActivityField,
  ActivityStatus,
  ActivityText,
  statusLabel,
} from '../components/ActivityCard';
import { BugScanControls, BugScanDiagnosticFindings } from '../components/ActivityServices';
import { Card, Label, type Theme } from '../components/PanelChrome';

export const BUG_HUNTER_SCREEN = 'bughunter';

type Hunt = Snapshot['hunts'][number];
type Conversation = Hunt['conversations'][number];

const row = { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 } as const;

function huntLabel(hunt: Hunt): string {
  if (!hunt.components.length) return 'General investigation';
  return hunt.components.join(', ');
}

function humanStatus(status: string): string {
  return statusLabel(status.replaceAll('-', ' '));
}

function statusTone(status: string) {
  if (status === 'running' || status === 'queued') return 'running';
  if (status === 'completed') return 'success';
  if (['blocked', 'failed', 'budget-exhausted'].includes(status)) return 'warning';
  return 'muted';
}

const qualificationLabels = {
  observed: 'Observation',
  'below-threshold': 'Below threshold',
  queued: 'Qualified · queued',
  running: 'Investigation running',
  investigated: 'Associated with a hunt',
};

function Diagnostics({
  theme,
  diagnostics,
}: {
  theme: Theme;
  diagnostics: NonNullable<Snapshot['diagnostics']>;
}) {
  const { intake, lastSuccessfulIntake, intakeError, blocker, paseoLastObservedAt, aggregates } =
    diagnostics;
  const findings = diagnostics.findings ?? [];
  return (
    <Card theme={theme}>
      <Label theme={theme} heading>
        Diagnostics
      </Label>
      <ActivityField theme={theme} label="Intake">
        {intake === 'error'
          ? 'Read failed'
          : intake === 'waiting'
            ? 'Diagnostic input unavailable'
            : 'Read complete'}
      </ActivityField>
      {lastSuccessfulIntake !== undefined && (
        <ActivityField theme={theme} label="Last successful read">
          {new Date(lastSuccessfulIntake).toLocaleString()}
        </ActivityField>
      )}
      <ActivityField theme={theme} label="Paseo evidence">
        {paseoLastObservedAt === undefined
          ? 'No Paseo observations received yet'
          : new Date(paseoLastObservedAt).toLocaleString()}
      </ActivityField>
      {intakeError && (
        <ActivityText theme={theme} tone="warning">
          {intakeError}
        </ActivityText>
      )}
      {blocker && (
        <ActivityText theme={theme} tone="warning">
          {blocker}
        </ActivityText>
      )}
      {diagnostics.repairBlocker && (
        <ActivityField theme={theme} label="Repair">
          {diagnostics.repairBlocker}
        </ActivityField>
      )}
      {findings.length > 0 && (
        <>
          <Label theme={theme} heading>
            Findings
          </Label>
          <BugScanDiagnosticFindings theme={theme} findings={findings} />
        </>
      )}
      {intake === 'ready' && aggregates.length === 0 && findings.length === 0 && (
        <Label theme={theme} muted>
          No recent events in the available evidence.
        </Label>
      )}
      {aggregates.map((item) => (
        <View key={item.key} style={{ gap: 2 }}>
          <ActivityText theme={theme} strong>
            {item.operation} · {item.code}
          </ActivityText>
          <ActivityText theme={theme} tone="muted">
            {[
              !item.threshold
                ? `${item.count} distinct`
                : `${item.count} / ${item.threshold} distinct failures`,
              qualificationLabels[item.status],
              item.minDurationMs === undefined
                ? undefined
                : item.maxDurationMs !== undefined && item.minDurationMs !== item.maxDurationMs
                  ? `${item.minDurationMs}–${item.maxDurationMs} ms`
                  : `${item.minDurationMs} ms`,
            ]
              .filter(Boolean)
              .join(' · ')}
          </ActivityText>
          <ActivityText theme={theme} tone="muted">
            {item.firstAt === item.lastAt
              ? new Date(item.lastAt).toLocaleString()
              : `${new Date(item.firstAt).toLocaleString()} – ${new Date(item.lastAt).toLocaleString()}`}
          </ActivityText>
          {item.message && !findings.some(({ code }) => code === item.code) && (
            <ActivityText theme={theme} tone="warning">
              {item.message}
            </ActivityText>
          )}
        </View>
      ))}
    </Card>
  );
}

function conversationLabel(conversation: Conversation): string {
  const stage = conversation.stage === 'scan' ? 'BugScan' : 'BugFix';
  return `${stage} · ${humanStatus(conversation.role)}`;
}

function HuntChat({
  huntId,
  conversation,
  theme,
}: {
  huntId: string;
  conversation: Conversation;
  theme: Theme;
}) {
  const [chat, setChat] = useState<Snapshot['chat']>();
  const timeline = useRef<ElementRef<typeof ScrollView>>(null);
  const followLatest = useRef(true);
  const stream = useSubscription(
    bugHunterSubscription,
    { huntId, agentId: conversation.id },
    (event) => {
      setChat(
        event.available && event.chat?.agentId === conversation.id
          ? event.chat
          : { agentId: conversation.id, unavailable: true, messages: [] },
      );
    },
  );
  const stale = stream.status === 'closed' || stream.status === 'error';

  if (!chat?.messages.length) {
    return (
      <ActivityText theme={theme} size={14} tone={stale || chat?.unavailable ? 'warning' : 'muted'}>
        {chat?.archived
          ? 'Chat ended. Open the native chat to see available history.'
          : stale || chat?.unavailable
            ? 'Chat history is unavailable.'
            : chat
              ? 'No messages yet.'
              : 'Loading chat…'}
      </ActivityText>
    );
  }

  return (
    <>
      {(stale || chat.unavailable) && (
        <ActivityText theme={theme} size={13} tone="warning">
          Chat updates are disconnected.
        </ActivityText>
      )}
      {chat.archived && (
        <ActivityText theme={theme} size={13} tone="muted">
          Chat ended
        </ActivityText>
      )}
      <ScrollView
        style={{ maxHeight: 480 }}
        contentContainerStyle={{ gap: 8 }}
        nestedScrollEnabled
        scrollEventThrottle={16}
        onScroll={({ nativeEvent }) => {
          const { contentOffset, contentSize, layoutMeasurement } = nativeEvent;
          followLatest.current =
            contentSize.height - contentOffset.y - layoutMeasurement.height < 40;
        }}
        onContentSizeChange={() => {
          if (followLatest.current) timeline.current?.scrollToEnd({ animated: false });
        }}
        ref={timeline}
      >
        {chat.messages.map((message) => (
          <View
            key={message.id}
            style={{ backgroundColor: theme.colors.surface2, borderRadius: 6, gap: 5, padding: 10 }}
          >
            <ActivityText theme={theme} size={12} strong tone="muted">
              {message.role === 'assistant' ? conversationLabel(conversation) : 'Request'}
            </ActivityText>
            <Text
              selectable
              style={{ color: theme.colors.foreground, fontSize: 14, lineHeight: 21 }}
            >
              {message.text}
            </Text>
          </View>
        ))}
      </ScrollView>
    </>
  );
}

function HuntDetails({
  hunt,
  theme,
  host,
  navigation,
}: Pick<PluginScreenProps, 'theme' | 'host' | 'navigation'> & {
  hunt: Hunt;
}) {
  const [agentId, setAgentId] = useState<string>();
  const toast = useToast();
  const conversation = hunt.conversations.find(({ id }) => id === agentId) ?? hunt.conversations[0];
  const fix = hunt.fix;
  const delivery = [
    fix?.implemented && 'Implemented',
    fix?.verified && 'Verified',
    fix?.integrated && 'Integrated',
    fix?.installed && 'Installed',
    fix?.recovered && 'Recovery verified',
  ].filter(Boolean);
  return (
    <View style={{ flex: 1, minWidth: 0, gap: 12 }}>
      <Card theme={theme}>
        <View style={row}>
          <Label theme={theme} heading>
            {huntLabel(hunt)}
          </Label>
          <ActivityStatus
            theme={theme}
            label={humanStatus(hunt.status)}
            tone={statusTone(hunt.status)}
          />
        </View>
        <ActivityText theme={theme} size={13} tone="muted">
          {hunt.automatic ? 'Automatic hunt' : 'Manual hunt'} ·{' '}
          {new Date(hunt.createdAt).toLocaleString()}
        </ActivityText>
        {hunt.failure && (
          <ActivityText theme={theme} size={14} tone="warning">
            {hunt.failure}
          </ActivityText>
        )}
        {fix && (
          <>
            <ActivityText theme={theme} size={14} strong>
              BugFix · {humanStatus(fix.status)}
            </ActivityText>
            <ActivityText theme={theme} size={13} tone="muted">
              {delivery.join(' · ') || 'Delivery pending'}
            </ActivityText>
            {fix.failure && (
              <ActivityText theme={theme} size={14} tone="warning">
                {fix.failure}
              </ActivityText>
            )}
          </>
        )}
      </Card>
      <Card theme={theme}>
        <View style={{ ...row, justifyContent: 'space-between' }}>
          <Label theme={theme} heading>
            Chat
          </Label>
          {conversation && navigation && (
            <ActivityButton
              theme={theme}
              label="Open native chat"
              onPress={() => {
                try {
                  navigation.openAgent({ agentId: conversation.id, serverId: host.id });
                } catch {
                  toast.error('Could not open the native chat.');
                }
              }}
            >
              <ActivityText theme={theme}>Open native chat</ActivityText>
              <Icon name="ArrowUpRight" color={theme.colors.foregroundMuted} size={13} />
            </ActivityButton>
          )}
        </View>
        {conversation ? (
          <>
            <View style={row}>
              {hunt.conversations.map((item) => {
                const peers = hunt.conversations.filter(
                  ({ role, stage }) => role === item.role && stage === item.stage,
                );
                const role = conversationLabel(item);
                const label =
                  peers.length > 1
                    ? `${role} ${peers.findIndex(({ id }) => id === item.id) + 1}`
                    : role;
                return (
                  <ActivityButton
                    key={item.id}
                    theme={theme}
                    label={label}
                    selected={item.id === conversation.id}
                    onPress={() => setAgentId(item.id)}
                  >
                    <ActivityText theme={theme} size={12}>
                      {label}
                    </ActivityText>
                  </ActivityButton>
                );
              })}
            </View>
            <HuntChat
              key={conversation.id}
              huntId={hunt.id}
              conversation={conversation}
              theme={theme}
            />
          </>
        ) : (
          <ActivityText theme={theme} size={14} tone="muted">
            No agent conversations recorded.
          </ActivityText>
        )}
      </Card>
      <Card theme={theme}>
        <Label theme={theme} heading>
          Findings
        </Label>
        {hunt.findings.length === 0 && (
          <ActivityText theme={theme} size={14} tone="muted">
            No findings recorded.
          </ActivityText>
        )}
        {hunt.findings.map(({ issueUrl, ...finding }, index) => (
          <View key={`${hunt.id}:${index}`} style={{ gap: 5, paddingVertical: 5 }}>
            <ActivityText theme={theme} strong size={13}>
              {finding.confidence === 'demonstrated' ? 'Confirmed cause' : 'Hypothesis'}
            </ActivityText>
            <Label theme={theme}>{finding.cause}</Label>
            {issueUrl && (
              <ActivityButton
                theme={theme}
                label="Open GitHub issue"
                onPress={() => {
                  void Linking.openURL(issueUrl).catch(() => {
                    toast.error('Could not open the GitHub issue.');
                  });
                }}
              >
                <ActivityText theme={theme}>Open GitHub issue</ActivityText>
                <Icon name="ArrowUpRight" color={theme.colors.foregroundMuted} size={13} />
              </ActivityButton>
            )}
            <ActivityText theme={theme} size={14}>
              Expected behavior · {finding.expectedBehavior}
            </ActivityText>
            <ActivityText theme={theme} size={14}>
              How it failed · {finding.mechanism}
            </ActivityText>
            {finding.remedy && (
              <ActivityText theme={theme} size={14}>
                Remedy · {finding.remedy}
              </ActivityText>
            )}
            {finding.acceptanceCriteria.map((criterion, index) => (
              <ActivityText key={index} theme={theme} size={13} tone="muted">
                Verify · {criterion}
              </ActivityText>
            ))}
            {finding.technicalDebt.map((debt, debtIndex) => (
              <ActivityText key={debtIndex} theme={theme} size={13} tone="muted">
                {debt.decision === 'immediate' ? 'Address now' : 'Deferred'} · {debt.problem} ·{' '}
                {debt.rationale}
              </ActivityText>
            ))}
          </View>
        ))}
      </Card>
    </View>
  );
}

function BugHunterInstallation(props: PluginScreenProps) {
  const { theme, layout } = props;
  const [width, setWidth] = useState(0);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [huntId, setHuntId] = useState<string>();
  const stream = useSubscription(bugHunterSubscription, {}, setSnapshot);
  const stale = stream.status === 'closed' || stream.status === 'error';
  const hunts =
    snapshot?.hunts.slice().sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id)) ??
    [];
  const hunt =
    hunts.find(({ id }) => id === huntId) ??
    hunts.find(({ status }) => status === 'running') ??
    hunts[0];
  const wide = width >= 760 && !layout.compact;

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ gap: 14, padding: layout.compact ? 12 : 20 }}
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
    >
      <View style={row}>
        <Icon name="Bug" size={20} color={theme.colors.accent} />
        <Label theme={theme} heading>
          BugHunter
        </Label>
        {snapshot?.available && snapshot.enabled === false && (
          <ActivityStatus theme={theme} label="Disabled" />
        )}
      </View>
      {stale && (
        <ActivityText theme={theme} size={14} tone="warning">
          {snapshot ? 'BugHunter updates are disconnected.' : 'Could not load BugHunter.'}
        </ActivityText>
      )}
      {!snapshot && !stale && (
        <Label theme={theme} muted>
          Loading BugHunter…
        </Label>
      )}
      {snapshot?.detailsError && (
        <ActivityText theme={theme} size={14} tone="warning">
          {snapshot.detailsError}
        </ActivityText>
      )}
      {snapshot?.available === false && (
        <Label theme={theme} muted>
          BugHunter is unavailable for this installation.
        </Label>
      )}
      {snapshot?.installationScan && (
        <Card theme={theme}>
          <Label theme={theme} heading>
            Installation scan
          </Label>
          <BugScanControls theme={theme} scan={snapshot.installationScan} />
        </Card>
      )}
      {snapshot?.diagnostics && <Diagnostics theme={theme} diagnostics={snapshot.diagnostics} />}
      {snapshot?.available && !hunt && (
        <Label theme={theme} muted>
          No hunts recorded yet.
        </Label>
      )}
      {snapshot?.available && hunt && (
        <View style={{ flexDirection: wide ? 'row' : 'column', gap: 14 }}>
          <View style={{ width: wide ? 230 : undefined }}>
            <Card theme={theme}>
              <Label theme={theme} heading>
                Hunt history
              </Label>
              <ScrollView
                style={{ maxHeight: wide ? 580 : 200 }}
                contentContainerStyle={{ gap: 6 }}
                nestedScrollEnabled
              >
                {hunts.map((item) => (
                  <ActivityButton
                    theme={theme}
                    key={item.id}
                    label={`${huntLabel(item)}, ${humanStatus(item.status)}, ${new Date(item.createdAt).toLocaleString()}`}
                    selected={item.id === hunt.id}
                    onPress={() => setHuntId(item.id)}
                  >
                    <View style={{ flex: 1, minWidth: 0, padding: 4, gap: 3 }}>
                      <ActivityText theme={theme} strong size={13} lines={2}>
                        {huntLabel(item)}
                      </ActivityText>
                      <ActivityText theme={theme} tone="muted" size={12}>
                        {new Date(item.createdAt).toLocaleString()}
                      </ActivityText>
                      <ActivityStatus
                        theme={theme}
                        label={humanStatus(item.status)}
                        tone={statusTone(item.status)}
                      />
                    </View>
                  </ActivityButton>
                ))}
              </ScrollView>
            </Card>
          </View>
          <HuntDetails key={hunt.id} {...props} hunt={hunt} />
        </View>
      )}
    </ScrollView>
  );
}

export function BugHunter(props: PluginScreenProps) {
  return <BugHunterInstallation key={props.host.id} {...props} />;
}
