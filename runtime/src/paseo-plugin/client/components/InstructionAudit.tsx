import { useEffect, useRef, useState, type ReactNode } from 'react';
import { View } from 'react-native';
import { useRpc, useSubscription, type PluginSidebarItemProps } from '@getpaseo/plugin/client';
import { Icon, Modal, SettingsSelect, SettingsSwitch } from '@getpaseo/plugin/client/ui';
import {
  auditSourceRpc,
  auditWorkspacesRpc,
  instructionAuditRpc,
  instructionAuditSubscription,
  type AuditCommand,
  type AuditFinding,
  type AuditMode,
  type AuditModel,
  type AuditStatus,
} from '../../shared/instruction-audit';
import { auditSourceNavigation, type AuditFileLocation } from '../audit-source-navigation';
import { ActivityButton, ActivityCard, ActivityStatus, ActivityText } from './ActivityCard';
import type { Theme } from './PanelChrome';

export const INSTRUCTION_AUDIT_REPORT_SCREEN = 'instruction-audit-report';

const row = { flexDirection: 'row', alignItems: 'center', gap: 5 } as const;
const sections = { gap: 6 } as const;
const auditCardStyle = (theme: Theme) => ({
  ...sections,
  padding: 7,
  backgroundColor: theme.colors.surface1,
  borderWidth: 1,
  borderColor: theme.colors.border,
  borderRadius: 6,
});
const phaseLabel: Record<AuditStatus['phase'], string> = {
  idle: 'Idle',
  monitoring: 'Monitoring',
  queued: 'Queued',
  auditing: 'Auditing',
  paused: 'Paused',
  'budget-limited': 'Budget limited',
  incomplete: 'Incomplete',
  error: 'Error',
};
const categoryLabel: Record<AuditFinding['category'], string> = {
  contradiction: 'Contradiction',
  ambiguity: 'Ambiguity',
  redundancy: 'Redundancy',
  verbosity: 'Verbosity',
  'outdated-guidance': 'Outdated guidance',
  'unavailable-tools': 'Unavailable tools',
  'delivery-failure': 'Delivery failure',
};

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function AuditSection({
  theme,
  label,
  summary,
  children,
}: {
  theme: Theme;
  label: string;
  summary: string;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <View style={sections}>
      <ActivityButton
        theme={theme}
        label={`${label}, ${summary}`}
        expanded={expanded}
        onPress={() => setExpanded((value) => !value)}
      >
        <View style={{ flex: 1 }}>
          <ActivityText theme={theme}>{summary}</ActivityText>
        </View>
        <Icon
          name={expanded ? 'ChevronDown' : 'ChevronRight'}
          size={12}
          color={theme.colors.foregroundMuted}
        />
      </ActivityButton>
      {expanded && children}
    </View>
  );
}

function ModelSettings({
  theme,
  mode,
  value,
  choices,
  disabled,
  onChange,
  children,
}: {
  theme: Theme;
  mode: AuditMode;
  value: AuditModel;
  choices: AuditStatus['modelChoices'];
  disabled: boolean;
  onChange: (model: AuditModel) => void;
  children?: ReactNode;
}) {
  const title = mode === 'manual' ? 'Manual' : 'Continuous';
  const selected = choices.find(({ model }) => model === value.model);
  const modelOptions = choices.map(({ label, model }) => ({ label, value: model }));
  if (!selected) {
    modelOptions.unshift({ label: `@${value.model} (unavailable)`, value: value.model });
  }
  const reasoningChoices = selected?.reasoning ?? [];
  const reasoningOptions = reasoningChoices.map((reasoning) => ({
    label: String(reasoning),
    value: reasoning,
  }));
  if (!reasoningChoices.includes(value.reasoning)) {
    reasoningOptions.unshift({ label: `${value.reasoning} (unavailable)`, value: value.reasoning });
  }
  return (
    <AuditSection
      theme={theme}
      label={`${title} model settings`}
      summary={`@${value.model} · ${value.reasoning}`}
    >
      <SettingsSelect
        label={`${title} model`}
        options={modelOptions}
        value={value.model}
        disabled={disabled || choices.length === 0}
        onValueChange={(model) => {
          const choice = choices.find((entry) => entry.model === model);
          if (!choice || choice.model === value.model) return;
          onChange({
            model,
            reasoning: choice.reasoning.includes(value.reasoning)
              ? value.reasoning
              : choice.defaultReasoning,
          });
        }}
      />
      <SettingsSelect
        label={`${title} reasoning`}
        options={reasoningOptions}
        value={value.reasoning}
        disabled={disabled || reasoningChoices.length === 0}
        onValueChange={(reasoning) => {
          if (reasoning !== value.reasoning && reasoningChoices.includes(reasoning)) {
            onChange({ model: value.model, reasoning });
          }
        }}
      />
      {children}
    </AuditSection>
  );
}

export function AuditFindings({
  theme,
  workspaceId,
  findings,
  openFile,
}: {
  theme: Theme;
  workspaceId: string;
  findings: AuditFinding[];
  openFile?: (target: AuditFileLocation) => void;
}) {
  const resolveSource = useRpc(auditSourceRpc);
  const [error, setError] = useState<string>();
  const [opening, setOpening] = useState<string>();
  const active = useRef(true);
  const sourceRequest = useRef<string | undefined>(undefined);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  async function open(sourceId: string) {
    if (!openFile || sourceRequest.current) return;
    sourceRequest.current = sourceId;
    setOpening(sourceId);
    setError(undefined);
    try {
      const target = await resolveSource({ workspaceId, sourceId });
      if (!active.current) return;
      if (target) openFile(target);
      else setError('The verified source is no longer available.');
    } catch (failure) {
      if (active.current) setError(errorMessage(failure));
    } finally {
      sourceRequest.current = undefined;
      if (active.current) setOpening(undefined);
    }
  }

  return (
    <View style={sections}>
      {findings.map((finding) => (
        <View
          key={finding.id}
          style={{
            gap: 4,
            padding: 6,
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: 4,
          }}
        >
          <ActivityText theme={theme} strong>
            {categoryLabel[finding.category]} · {finding.confidence} · {finding.status}
          </ActivityText>
          <ActivityText theme={theme}>{finding.explanation}</ActivityText>
          {finding.sources.map((source) =>
            openFile ? (
              <ActivityButton
                key={source.id}
                theme={theme}
                label={`Open source ${source.label}`}
                disabled={opening !== undefined}
                onPress={() => void open(source.id)}
              >
                <ActivityText theme={theme} tone="running">
                  {opening === source.id ? 'Opening source…' : source.label}
                </ActivityText>
              </ActivityButton>
            ) : (
              <ActivityText key={source.id} theme={theme} tone="muted">
                {source.label}
              </ActivityText>
            ),
          )}
        </View>
      ))}
      {error && (
        <ActivityText theme={theme} tone="warning">
          {error}
        </ActivityText>
      )}
    </View>
  );
}

export function WorkspaceInstructionAudit({
  theme,
  workspaceId,
  workspaceLabel,
  workspaceSelector,
  openScreen,
  openFile,
  collapsible = false,
}: {
  theme: Theme;
  workspaceId: string;
  workspaceLabel: string;
  workspaceSelector?: ReactNode;
  collapsible?: boolean;
  openScreen: PluginSidebarItemProps['openScreen'];
  openFile?: (target: AuditFileLocation) => void;
}) {
  const command = useRpc(instructionAuditRpc);
  const [status, setStatus] = useState<AuditStatus>();
  const [expanded, setExpanded] = useState(false);
  const [requestedApproval, setRequestedApproval] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const active = useRef(true);
  const streamSequence = useRef(0);
  const stream = useSubscription(instructionAuditSubscription, { workspaceId }, (next) => {
    if (!active.current || next.workspaceId !== workspaceId) return;
    streamSequence.current++;
    setStatus(next);
  });

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  async function send(request: AuditCommand) {
    if (inFlight.current) return;
    inFlight.current = true;
    const sequence = streamSequence.current;
    setBusy(true);
    setError(undefined);
    const mode =
      request.action === 'run'
        ? 'manual'
        : request.action === 'continuous' && request.enabled
          ? 'continuous'
          : undefined;
    if (mode) setRequestedApproval(undefined);
    try {
      const next = await command(request);
      if (!active.current || next.workspaceId !== workspaceId) return;
      if (sequence === streamSequence.current) setStatus(next);
      if (next.approval && next.approval.mode === mode)
        setRequestedApproval(next.approval.boundary.revision);
    } catch (failure) {
      if (active.current) setError(errorMessage(failure));
    } finally {
      inFlight.current = false;
      if (active.current) setBusy(false);
    }
  }

  const disconnected = stream.status === 'error' || stream.status === 'closed';

  function renderCard(controls: ReactNode) {
    if (collapsible) {
      return (
        <ActivityCard
          theme={theme}
          title="Instruction Audit"
          icon="ClipboardCheck"
          summary={null}
          summaryLabel="Workspace instruction conflicts"
          status={disconnected ? 'Unavailable' : status ? phaseLabel[status.phase] : 'Loading'}
          open={expanded}
          onToggle={() => setExpanded((open) => !open)}
        >
          {controls}
        </ActivityCard>
      );
    }
    return (
      <View style={auditCardStyle(theme)}>
        <AuditHeading theme={theme} phase={status?.phase} />
        {controls}
      </View>
    );
  }

  if (!status) {
    return renderCard(
      <>
        {workspaceSelector}
        <ActivityText theme={theme} tone={disconnected ? 'warning' : 'muted'}>
          {disconnected ? 'Could not load Instruction Audit.' : 'Loading Instruction Audit…'}
        </ActivityText>
      </>,
    );
  }
  const approval = status.approval;
  const visibleApproval = approval?.boundary.revision === requestedApproval ? approval : null;
  const manualApproval = visibleApproval?.mode === 'manual' ? visibleApproval : undefined;
  const recurringApproval = visibleApproval?.mode === 'continuous' ? visibleApproval : undefined;
  const disabled = disconnected || busy;
  const manualDisabled = disabled || manualApproval !== undefined;
  const count = status.conflictCount === null ? 'unknown' : String(status.conflictCount);

  return renderCard(
    <>
      {workspaceSelector}
      {disconnected && (
        <ActivityText theme={theme} tone="warning">
          Instruction Audit updates are disconnected.
        </ActivityText>
      )}
      {status.detail && (
        <View accessibilityLiveRegion="polite">
          <ActivityText theme={theme} tone={status.phase === 'error' ? 'warning' : 'muted'}>
            {status.detail}
          </ActivityText>
        </View>
      )}
      {error && (
        <ActivityText theme={theme} tone="warning">
          {error}
        </ActivityText>
      )}
      <SettingsSwitch
        label="Continuous Audit"
        value={status.settings.enabled}
        disabled={disabled || (!status.continuousAvailable && !status.settings.enabled)}
        onValueChange={(enabled) => void send({ action: 'continuous', workspaceId, enabled })}
      />
      <ModelSettings
        theme={theme}
        mode="continuous"
        value={status.settings.continuous}
        choices={status.modelChoices}
        disabled={disabled}
        onChange={(model) =>
          void send({ action: 'configure', mode: 'continuous', workspaceId, model })
        }
      >
        {status.grant.continuous && (
          <ConsentButton
            theme={theme}
            label="Revoke hosted Continuous Audit access"
            disabled={disabled}
            onPress={() => void send({ action: 'revoke', workspaceId, mode: 'continuous' })}
          />
        )}
      </ModelSettings>
      <View style={row}>
        <View style={{ flex: 1 }}>
          <ActivityText theme={theme}>Manual Audit</ActivityText>
        </View>
        <ActivityButton
          theme={theme}
          label="Run Manual Audit"
          disabled={manualDisabled || status.manualRunning}
          onPress={() => void send({ action: 'run', workspaceId })}
        >
          <Icon name="Play" size={11} color={theme.colors.accent} />
          <ActivityText theme={theme} strong>
            {status.manualRunning ? 'Running…' : 'Run'}
          </ActivityText>
        </ActivityButton>
      </View>
      <ModelSettings
        theme={theme}
        mode="manual"
        value={status.settings.manual}
        choices={status.modelChoices}
        disabled={manualDisabled}
        onChange={(model) => void send({ action: 'configure', mode: 'manual', workspaceId, model })}
      >
        <ConsentButton
          theme={theme}
          label="Run local static checks"
          disabled={manualDisabled || status.manualRunning}
          onPress={() => void send({ action: 'run', workspaceId, consent: 'static' })}
        />
        {status.grant.manual && (
          <ConsentButton
            theme={theme}
            label="Revoke hosted Manual Audit access"
            disabled={manualDisabled}
            onPress={() => void send({ action: 'revoke', workspaceId, mode: 'manual' })}
          />
        )}
      </ModelSettings>
      {manualApproval && (
        <View style={sections}>
          <ActivityText theme={theme} strong>
            Allow hosted Manual Audit?
          </ActivityText>
          <AuditApprovalBoundary theme={theme} boundary={manualApproval.boundary} />
          <ConsentButton
            theme={theme}
            label="Allow this audit only"
            disabled={disabled}
            onPress={() =>
              void send({
                action: 'run',
                workspaceId,
                consent: 'once',
                boundaryRevision: manualApproval.boundary.revision,
              })
            }
          />
          <ConsentButton
            theme={theme}
            label="Remember for this workspace and source scope"
            disabled={disabled}
            onPress={() =>
              void send({
                action: 'run',
                workspaceId,
                consent: 'remember',
                boundaryRevision: manualApproval.boundary.revision,
              })
            }
          />
          <ConsentButton
            theme={theme}
            label="Run local static checks"
            disabled={disabled}
            onPress={() => void send({ action: 'run', workspaceId, consent: 'static' })}
          />
          <ConsentButton
            theme={theme}
            label="Cancel"
            disabled={busy}
            onPress={() => setRequestedApproval(undefined)}
          />
        </View>
      )}
      {recurringApproval && (
        <Modal
          title="Allow recurring hosted Continuous Audit?"
          open
          onOpenChange={(open) => {
            if (!open) setRequestedApproval(undefined);
          }}
        >
          <Modal.Content>
            <ActivityText theme={theme}>
              While Continuous Audit is on for {workspaceLabel}, LTCook sends instruction excerpts
              within the approved source scope to the provider below for a baseline and after
              relevant changes.
            </ActivityText>
            <AuditApprovalBoundary theme={theme} boundary={recurringApproval.boundary} />
            {error && (
              <ActivityText theme={theme} tone="warning">
                {error}
              </ActivityText>
            )}
            <ConsentButton
              theme={theme}
              label="Allow recurring hosted audits"
              disabled={disabled}
              onPress={() =>
                void send({
                  action: 'continuous',
                  workspaceId,
                  enabled: true,
                  boundaryRevision: recurringApproval.boundary.revision,
                })
              }
            />
            <ConsentButton
              theme={theme}
              label="Cancel recurring authorization"
              disabled={busy}
              onPress={() => setRequestedApproval(undefined)}
            />
          </Modal.Content>
        </Modal>
      )}
      <AuditSection
        theme={theme}
        label="Instruction conflicts"
        summary={`Instruction conflicts · ${count}${status.partial && status.conflictCount !== null ? ' (partial)' : ''}`}
      >
        {status.conflicts.length ? (
          <AuditFindings
            theme={theme}
            workspaceId={workspaceId}
            findings={status.conflicts}
            openFile={openFile}
          />
        ) : (
          <ActivityText theme={theme} tone="muted">
            {status.conflictCount === null
              ? 'No complete conflict baseline yet.'
              : 'No known conflicts.'}
          </ActivityText>
        )}
      </AuditSection>
      {status.lastAudit ? (
        <ReportButton
          theme={theme}
          label="Last full audit"
          report={status.lastAudit}
          workspaceId={workspaceId}
          openScreen={openScreen}
        />
      ) : (
        <ActivityText theme={theme} tone="muted">
          Last full audit · —
        </ActivityText>
      )}
      {status.latestReport && status.latestReport.id !== status.lastAudit?.id && (
        <ReportButton
          theme={theme}
          label="Latest audit report"
          report={status.latestReport}
          workspaceId={workspaceId}
          openScreen={openScreen}
        />
      )}
    </>,
  );
}

function ReportButton({
  theme,
  label,
  report,
  workspaceId,
  openScreen,
}: {
  theme: Theme;
  label: string;
  report: NonNullable<AuditStatus['lastAudit']>;
  workspaceId: string;
  openScreen: PluginSidebarItemProps['openScreen'];
}) {
  return (
    <ActivityButton
      theme={theme}
      label={`Open ${label.toLowerCase()}`}
      onPress={() =>
        openScreen({
          screenId: INSTRUCTION_AUDIT_REPORT_SCREEN,
          params: { workspaceId, runId: report.id },
        })
      }
    >
      <ActivityText theme={theme} tone="running">
        {label} · {new Date(report.finishedAt).toLocaleString()}
      </ActivityText>
    </ActivityButton>
  );
}

function AuditHeading({ theme, phase }: { theme: Theme; phase?: AuditStatus['phase'] }) {
  return (
    <View style={row}>
      <View style={{ flex: 1 }}>
        <ActivityText theme={theme} strong size={12}>
          Instruction Audit
        </ActivityText>
      </View>
      {phase && (
        <View accessibilityLiveRegion="polite">
          <ActivityStatus theme={theme} label={phaseLabel[phase]} />
        </View>
      )}
    </View>
  );
}

function AuditApprovalBoundary({
  theme,
  boundary,
}: {
  theme: Theme;
  boundary: NonNullable<AuditStatus['approval']>['boundary'];
}) {
  return (
    <ActivityText theme={theme}>
      {[boundary.provider, boundary.endpoint, boundary.dataHandling, ...boundary.sources].join(
        ' · ',
      )}
    </ActivityText>
  );
}

function ConsentButton({
  theme,
  label,
  onPress,
  disabled,
}: {
  theme: Theme;
  label: string;
  onPress: () => void;
  disabled: boolean;
}) {
  return (
    <ActivityButton theme={theme} label={label} onPress={onPress} disabled={disabled}>
      <ActivityText theme={theme}>{label}</ActivityText>
    </ActivityButton>
  );
}

export function InstructionAudit(props: PluginSidebarItemProps) {
  const { theme } = props;
  const list = useRpc(auditWorkspacesRpc);
  const [workspaces, setWorkspaces] = useState<Awaited<ReturnType<typeof list>>>();
  const [selected, setSelected] = useState('');
  const [error, setError] = useState<string>();

  useEffect(() => {
    let active = true;
    void list({}).then(
      (entries) => {
        if (active) setWorkspaces(entries);
      },
      (failure: unknown) => {
        if (active) setError(errorMessage(failure));
      },
    );
    return () => {
      active = false;
    };
  }, [list]);

  const workspace =
    workspaces?.find(({ id }) => id === selected) ??
    (workspaces?.length === 1 ? workspaces[0] : undefined);
  const workspaceSelector = workspaces?.length ? (
    <SettingsSelect
      label="Audit workspace"
      options={[
        ...(!workspace ? [{ value: '', label: 'Select workspace' }] : []),
        ...workspaces.map(({ id, label, directory }) => ({
          value: id,
          label: `${label} · ${directory}`,
        })),
      ]}
      value={workspace?.id ?? ''}
      onValueChange={setSelected}
    />
  ) : null;

  if (workspace) {
    return (
      <WorkspaceInstructionAudit
        key={`${props.host.id}:${workspace.id}`}
        theme={theme}
        workspaceId={workspace.id}
        workspaceLabel={workspace.label}
        workspaceSelector={workspaceSelector}
        openFile={auditSourceNavigation(props)}
        openScreen={props.openScreen}
      />
    );
  }

  return (
    <View style={auditCardStyle(theme)}>
      <AuditHeading theme={theme} />
      {workspaceSelector ?? (
        <ActivityText theme={theme} tone={error ? 'warning' : 'muted'}>
          {error ??
            (workspaces ? 'No audit workspaces are available.' : 'Loading audit workspaces…')}
        </ActivityText>
      )}
    </View>
  );
}
