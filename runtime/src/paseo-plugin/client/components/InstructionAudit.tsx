import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { View } from 'react-native';
import { useRpc, useSubscription, type PluginSidebarItemProps } from '@getpaseo/plugin/client';
import { Icon, Modal, SettingsSelect, SettingsSwitch } from '@getpaseo/plugin/client/ui';
import {
  auditSourceRpc,
  globalInstructionAuditRpc,
  instructionAuditRpc,
  instructionAuditSubscription,
} from '../../shared/instruction-audit';
import {
  type AuditCommand,
  type AuditFinding,
  type AuditMode,
  type AuditModel,
  type AuditStatus,
  type GlobalInstructionAuditResult,
} from '@ltcook/inspection-contracts/instruction-audit';
import type { CatalogScope } from '@ltcook/inspection-contracts/catalog';
import type { AuditFileLocation } from '../audit-source-navigation';
import { CATALOG_SCREEN } from '../screens/Catalog';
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
  'unavailable-skills': 'Unavailable skills',
  'applicability-conflict': 'Applicability conflict',
  'unexpected-exposure': 'Unexpected exposure',
  'missing-capability': 'Missing capability',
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
  agentId,
  findings,
  openFile,
  catalog,
  openScreen,
}: {
  theme: Theme;
  workspaceId: string;
  agentId?: string;
  findings: AuditFinding[];
  openFile?: (target: AuditFileLocation) => void;
  catalog?: NonNullable<AuditStatus['latestReport']>['catalog'];
  openScreen?: PluginSidebarItemProps['openScreen'];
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
      const target = await resolveSource({
        workspaceId,
        ...(agentId ? { agentId } : {}),
        sourceId,
      });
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
      {findings.map((finding) => {
        const captured = finding.catalog ?? catalog;
        return (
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
            {finding.sources.map((source) => (
              <View key={source.id} style={{ gap: 4 }}>
                {openFile && source.locationAvailable !== false ? (
                  <ActivityButton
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
                  <ActivityText theme={theme} tone="muted">
                    {source.label}
                  </ActivityText>
                )}
                {source.catalogEntryId && captured && openScreen && (
                  <View testID={`ltcook-instruction-audit-catalog-${captured.id}`}>
                    <ActivityButton
                      theme={theme}
                      label={`Inspect Catalog entry ${source.label}`}
                      onPress={() =>
                        openCatalogEntry({
                          openScreen,
                          scope: captured.scope,
                          snapshotId: captured.id,
                          entryId: source.catalogEntryId!,
                        })
                      }
                    >
                      <ActivityText theme={theme} tone="running">
                        Inspect Catalog entry · {source.label}
                      </ActivityText>
                    </ActivityButton>
                  </View>
                )}
              </View>
            ))}
          </View>
        );
      })}
      {error && (
        <ActivityText theme={theme} tone="warning">
          {error}
        </ActivityText>
      )}
    </View>
  );
}

function openCatalogEntry({
  openScreen,
  scope,
  snapshotId,
  entryId,
}: {
  openScreen: PluginSidebarItemProps['openScreen'];
  scope: CatalogScope;
  snapshotId: string;
  entryId: string;
}) {
  openScreen({
    screenId: CATALOG_SCREEN,
    params: {
      scope: JSON.stringify(scope),
      category: 'instructions',
      snapshotId,
      entryId,
    },
  });
}

export function AuditCatalogButton({
  theme,
  label,
  scope,
  openScreen,
  testID,
  snapshot,
  entryId,
}: {
  theme: Theme;
  label: string;
  scope: CatalogScope;
  openScreen: PluginSidebarItemProps['openScreen'];
  testID: string;
  snapshot?: NonNullable<AuditStatus['latestReport']>['catalog'];
  entryId?: string;
}) {
  return (
    <View testID={testID}>
      <ActivityButton
        theme={theme}
        label={label}
        onPress={() =>
          openScreen({
            screenId: CATALOG_SCREEN,
            params: {
              scope: JSON.stringify(snapshot?.scope ?? scope),
              category: 'instructions',
              ...(snapshot ? { snapshotId: snapshot.id } : {}),
              ...(entryId ? { entryId } : {}),
            },
          })
        }
      >
        <ActivityText theme={theme} tone="running">
          {label}
          {snapshot ? ` · ${new Date(snapshot.capturedAt).toLocaleString()}` : ''}
        </ActivityText>
      </ActivityButton>
    </View>
  );
}

export function WorkspaceInstructionAudit({
  theme,
  workspaceId,
  workspaceLabel,
  selectedAgentId,
  selectedAgentWorkspaceId,
  openScreen,
  openFile,
}: {
  theme: Theme;
  workspaceId: string;
  workspaceLabel: string;
  selectedAgentId?: string;
  selectedAgentWorkspaceId?: string;
  openScreen: PluginSidebarItemProps['openScreen'];
  openFile?: (target: AuditFileLocation) => void;
}) {
  const command = useRpc(instructionAuditRpc);
  const [sessionScopeAgentId, setSessionScopeAgentId] = useState<string>();
  const agentId =
    selectedAgentId && selectedAgentId === sessionScopeAgentId ? selectedAgentId : undefined;
  const auditWorkspaceId = agentId ? (selectedAgentWorkspaceId ?? workspaceId) : workspaceId;
  const auditScope = useMemo(
    () => ({ workspaceId: auditWorkspaceId, ...(agentId ? { agentId } : {}) }),
    [agentId, auditWorkspaceId],
  );
  const scopeIdentity = JSON.stringify(auditScope);
  const activeScopeIdentity = useRef(scopeIdentity);
  activeScopeIdentity.current = scopeIdentity;
  const [status, setStatus] = useState<AuditStatus>();
  const [expanded, setExpanded] = useState(false);
  const [requestedApproval, setRequestedApproval] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const active = useRef(true);
  const streamSequence = useRef(0);
  const stream = useSubscription(instructionAuditSubscription, auditScope, (next) => {
    if (
      !active.current ||
      activeScopeIdentity.current !== scopeIdentity ||
      next.workspaceId !== auditWorkspaceId ||
      next.agentId !== agentId
    )
      return;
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
    const requestScopeIdentity = scopeIdentity;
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
      if (
        !active.current ||
        activeScopeIdentity.current !== requestScopeIdentity ||
        next.workspaceId !== auditWorkspaceId ||
        next.agentId !== agentId
      )
        return;
      if (sequence === streamSequence.current) setStatus(next);
      if (next.approval && next.approval.mode === mode)
        setRequestedApproval(next.approval.boundary.revision);
    } catch (failure) {
      if (active.current && activeScopeIdentity.current === requestScopeIdentity) {
        setError(errorMessage(failure));
      }
    } finally {
      inFlight.current = false;
      if (active.current) setBusy(false);
    }
  }

  const disconnected = stream.status === 'error' || stream.status === 'closed';
  const scopeSelector = selectedAgentId ? (
    <SettingsSelect
      testID="ltcook-instruction-audit-agent-scope"
      label="Audit scope"
      value={agentId ? `agent:${agentId}` : 'workspace'}
      options={[
        { value: 'workspace', label: `Workspace · ${workspaceLabel}` },
        { value: `agent:${selectedAgentId}`, label: `Selected session · ${selectedAgentId}` },
      ]}
      onValueChange={(value) => {
        setSessionScopeAgentId(value === 'workspace' ? undefined : selectedAgentId);
        setStatus(undefined);
        setRequestedApproval(undefined);
        setError(undefined);
      }}
    />
  ) : null;
  const currentCatalogScope: CatalogScope = agentId
    ? { kind: 'agent', agentId }
    : { kind: 'workspace', workspaceId };
  const catalogAction = (
    <AuditCatalogButton
      theme={theme}
      label={
        agentId
          ? `Open Catalog · Agent ${agentId} · Instructions`
          : 'Open Catalog · Workspace Instructions'
      }
      scope={currentCatalogScope}
      openScreen={openScreen}
      testID="ltcook-instruction-audit-catalog-current"
    />
  );

  function renderCard(controls: ReactNode) {
    return (
      <ActivityCard
        theme={theme}
        title="Instruction Audit"
        icon="ClipboardCheck"
        summary={null}
        summaryLabel={
          agentId ? `Session instruction conflicts · ${agentId}` : 'Workspace instruction conflicts'
        }
        status={disconnected ? 'Unavailable' : status ? phaseLabel[status.phase] : 'Loading'}
        open={expanded}
        onToggle={() => setExpanded((open) => !open)}
      >
        {scopeSelector}
        {catalogAction}
        {controls}
      </ActivityCard>
    );
  }

  if (!status) {
    return renderCard(
      <>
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
      {agentId && (
        <ActivityText theme={theme} tone="muted">
          Session-specific Instruction Audit · Agent {agentId}. Only eligible session guidance
          covered by a session-specific authorization is sent to hosted evaluation. Raw
          conversations and captured system prompts remain excluded.
        </ActivityText>
      )}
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
      {!agentId && (
        <>
          <SettingsSwitch
            label="Continuous Audit"
            value={status.settings.enabled}
            disabled={disabled || (!status.continuousAvailable && !status.settings.enabled)}
            onValueChange={(enabled) => void send({ action: 'continuous', ...auditScope, enabled })}
          />
          <ModelSettings
            theme={theme}
            mode="continuous"
            value={status.settings.continuous}
            choices={status.modelChoices}
            disabled={disabled}
            onChange={(model) =>
              void send({ action: 'configure', mode: 'continuous', ...auditScope, model })
            }
          >
            {status.grant.continuous && (
              <ConsentButton
                theme={theme}
                label="Revoke hosted Continuous Audit access"
                disabled={disabled}
                onPress={() => void send({ action: 'revoke', ...auditScope, mode: 'continuous' })}
              />
            )}
          </ModelSettings>
        </>
      )}
      <View style={row}>
        <View style={{ flex: 1 }}>
          <ActivityText theme={theme}>Manual Audit</ActivityText>
        </View>
        <ActivityButton
          theme={theme}
          label="Run Manual Audit"
          disabled={manualDisabled || status.manualRunning}
          onPress={() => void send({ action: 'run', ...auditScope })}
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
        onChange={(model) =>
          void send({ action: 'configure', mode: 'manual', ...auditScope, model })
        }
      >
        <ConsentButton
          theme={theme}
          label="Run local static checks"
          disabled={manualDisabled || status.manualRunning}
          onPress={() => void send({ action: 'run', ...auditScope, consent: 'static' })}
        />
        {status.grant.manual && (
          <ConsentButton
            theme={theme}
            label="Revoke hosted Manual Audit access"
            disabled={manualDisabled}
            onPress={() => void send({ action: 'revoke', ...auditScope, mode: 'manual' })}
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
                ...auditScope,
                consent: 'once',
                boundaryRevision: manualApproval.boundary.revision,
              })
            }
          />
          <ConsentButton
            theme={theme}
            label={
              agentId
                ? 'Remember for this session and source scope'
                : 'Remember for this workspace and source scope'
            }
            disabled={disabled}
            onPress={() =>
              void send({
                action: 'run',
                ...auditScope,
                consent: 'remember',
                boundaryRevision: manualApproval.boundary.revision,
              })
            }
          />
          <ConsentButton
            theme={theme}
            label="Run local static checks"
            disabled={disabled}
            onPress={() => void send({ action: 'run', ...auditScope, consent: 'static' })}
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
                  ...auditScope,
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
            workspaceId={auditWorkspaceId}
            agentId={agentId}
            findings={status.conflicts}
            openFile={openFile}
            openScreen={openScreen}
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
          workspaceId={auditWorkspaceId}
          agentId={agentId}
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
          workspaceId={auditWorkspaceId}
          agentId={agentId}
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
  agentId,
  openScreen,
}: {
  theme: Theme;
  label: string;
  report: NonNullable<AuditStatus['lastAudit']>;
  workspaceId: string;
  agentId?: string;
  openScreen: PluginSidebarItemProps['openScreen'];
}) {
  return (
    <View style={sections}>
      <ActivityButton
        theme={theme}
        label={`Open ${label.toLowerCase()}`}
        onPress={() =>
          openScreen({
            screenId: INSTRUCTION_AUDIT_REPORT_SCREEN,
            params: {
              workspaceId,
              runId: report.id,
              ...(agentId ? { agentId } : {}),
            },
          })
        }
      >
        <ActivityText theme={theme} tone="running">
          {label} · {new Date(report.finishedAt).toLocaleString()}
        </ActivityText>
      </ActivityButton>
      {report.catalog ? (
        <AuditCatalogButton
          theme={theme}
          label="Open evaluated Catalog snapshot"
          scope={report.catalog.scope}
          snapshot={report.catalog}
          openScreen={openScreen}
          testID={`ltcook-instruction-audit-catalog-${report.catalog.id}`}
        />
      ) : (
        <ActivityText theme={theme} tone="muted">
          No retained Catalog snapshot is linked to this report.
        </ActivityText>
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
    <View style={sections}>
      <ActivityText theme={theme}>
        {[boundary.provider, boundary.endpoint, boundary.dataHandling, ...boundary.sources].join(
          ' · ',
        )}
      </ActivityText>
      {boundary.session && (
        <>
          <ActivityText theme={theme} strong>
            Authorized session · Agent {boundary.session.agentId} · Native session{' '}
            {boundary.session.nativeSessionId} · Checkout {boundary.session.checkoutId}
          </ActivityText>
          <ActivityText theme={theme}>
            Only eligible session guidance covered by a session-specific authorization is sent to
            hosted evaluation. Raw conversations and captured system prompts remain excluded.
          </ActivityText>
        </>
      )}
    </View>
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

export function GlobalInstructionAudit({ theme }: { theme: Theme }) {
  const check = useRpc(globalInstructionAuditRpc);
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<GlobalInstructionAuditResult>();
  const [error, setError] = useState<string>();

  async function checkGlobal() {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setError(undefined);
    setResult(undefined);
    try {
      setResult(await check({}));
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  return (
    <View style={auditCardStyle(theme)}>
      <ActivityText theme={theme} strong size={12}>
        Instruction Audit
      </ActivityText>
      <ActivityButton
        theme={theme}
        label="Check global"
        disabled={pending}
        onPress={() => void checkGlobal()}
      >
        <ActivityText theme={theme} strong>
          {pending ? 'Checking…' : 'Check global'}
        </ActivityText>
      </ActivityButton>
      <View accessibilityLiveRegion="polite">
        {error && (
          <ActivityText theme={theme} tone="warning">
            {error}
          </ActivityText>
        )}
        {result && (
          <ActivityStatus
            theme={theme}
            label={
              result.status === 'complete' ? 'Global check complete' : 'Global check incomplete'
            }
            tone={result.status === 'complete' ? 'success' : 'warning'}
          />
        )}
      </View>
      {result && (
        <>
          {result.findings.length === 0 ? (
            <ActivityText theme={theme} tone="muted">
              No findings
            </ActivityText>
          ) : (
            <AuditSection
              theme={theme}
              label="Findings"
              summary={
                result.findings.length === 1 ? '1 finding' : `${result.findings.length} findings`
              }
            >
              {result.findings.map((finding) => (
                <View key={finding.id} style={sections}>
                  <ActivityText theme={theme} strong>
                    {categoryLabel[finding.category]} · {finding.confidence}
                  </ActivityText>
                  <ActivityText theme={theme}>{finding.explanation}</ActivityText>
                  {finding.sources.map((source) => (
                    <ActivityText key={source.id} theme={theme} tone="muted">
                      {source.label}
                    </ActivityText>
                  ))}
                </View>
              ))}
            </AuditSection>
          )}
          <AuditSection theme={theme} label="Coverage" summary="Coverage · Local static checks">
            {result.coverage.map(({ category, status, detail }) => (
              <View key={category} style={sections}>
                <ActivityText theme={theme} strong>
                  {category.includes('/') ? category : category.replaceAll('-', ' ')} ·{' '}
                  {status.replaceAll('-', ' ')}
                </ActivityText>
                <ActivityText theme={theme} tone="muted">
                  {detail}
                </ActivityText>
              </View>
            ))}
          </AuditSection>
        </>
      )}
    </View>
  );
}
