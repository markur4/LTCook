import { defineRpc } from '@getpaseo/plugin';
import {
  useAgent,
  useRpc,
  type PluginClientContext,
  type PluginWorkspacePanelProps,
  type PluginHostProps,
  type PluginOpenScreenInput,
  type PluginScreenProps,
} from '@getpaseo/plugin/client';
import { useCallback, useEffect, useState } from 'react';
import { ScrollView, Text, TextInput, View } from 'react-native';
import { EvalRequestSchema, EvalResponseSchema } from '../../shared/evals';
import { auditReportRpc } from '../../shared/instruction-audit';
import { type AuditReport } from '@ltcook/inspection-contracts/instruction-audit';
import { auditSourceNavigation } from '../audit-source-navigation';
import { AuditCatalogButton, AuditFindings } from '../components/InstructionAudit';
import { Action, Card, Label } from '../components/PanelChrome';
import { useFocusedAgent, useSessionTeam } from '../explorer-panels';

const evalsRpc = defineRpc({
  name: 'ltcook.evals.diagnostics',
  input: EvalRequestSchema,
  output: EvalResponseSchema,
});
const evalLabels: Record<string, string> = {
  preparation: 'Preparing',
  'instruction-static': 'Instruction Audit · static',
  'instruction-semantic': 'Instruction Audit · semantic',
  static: 'Instruction Audit · static',
  semantic: 'Instruction Audit · semantic',
  behavior: 'Behavior Evaluation',
  bottlenecks: 'Bottleneck Attribution',
  summarization: 'Summarization evaluations',
  'paseo-comparison': 'Paseo tool and instruction comparison',
  'paseo-instruction-audit': 'Instruction Audit · Paseo comparison',
  'paseo-behavior': 'Behavior Evaluation · Paseo comparison',
};
function hostedComparisonStatus(value: { liveStatus?: string; hostedAttempts?: number }): string {
  const attempts = value.hostedAttempts ?? 0;
  if (value.liveStatus === 'not-requested') return 'Model-free checks only';
  if (value.liveStatus === 'complete') return `Hosted comparison complete · ${attempts}/3 attempts`;
  return `Hosted comparison pending · ${attempts}/3 attempts`;
}

function resultSummary(report: any): string[] {
  return Object.entries(report.result?.results ?? {}).map(([name, value]: [string, any]) => {
    if (name === 'paseo-comparison') return hostedComparisonStatus(value);
    if (name === 'summarization')
      return `Summarization qualification · ${value?.complete ? value.verdict : 'in progress'}`;
    if (name === 'bottlenecks')
      return `Bottleneck Attribution: ${((value?.totalElapsedMs ?? 0) / 1000).toFixed(2)}s from the same executions`;
    const tasks = Array.isArray(value) ? value : value?.tasks;
    if (Array.isArray(tasks)) {
      const passed = tasks.filter((task) => task.success).length;
      return `${evalLabels[name] ?? name}: ${passed}/${tasks.length} passed; ${tasks.filter((task) => task.attempts?.length > 1).length} retried`;
    }
    if (Array.isArray(value?.findings))
      return `${evalLabels[name] ?? name}: ${value.findings.length} potential findings`;
    return `${evalLabels[name] ?? name}: ${value?.resourceCount ?? 0} resources`;
  });
}

export function AgentEvalsPanel({
  client,
  theme,
  host,
  workspaceId,
}: PluginWorkspacePanelProps & { client: Pick<PluginClientContext, 'composers'> }) {
  const focused = useFocusedAgent(client, host.id);
  const native = useAgent(focused ?? '', ({ workspaceId, status }) => ({ workspaceId, status }));
  const agentId = native?.workspaceId === workspaceId ? focused?.id : undefined;
  const team = useSessionTeam(agentId, native?.status)?.context;
  return (
    <ScrollView contentContainerStyle={{ padding: 16 }}>
      <Diagnostics
        theme={theme}
        workspaceRoot={team?.workspaceRoot}
        sessionId={team?.sessionId}
        teamId={team?.teamId}
      />
    </ScrollView>
  );
}

function Diagnostics({
  theme,
  workspaceRoot,
  sessionId,
  teamId,
}: {
  theme: PluginHostProps['theme'];
  workspaceRoot?: string;
  sessionId?: string;
  teamId?: string | null;
}) {
  const [setup, setSetup] = useState<'current' | 'synthetic' | 'default'>('default');
  const [repetitions, setRepetitions] = useState('1');
  const [scenario, setScenario] = useState<
    'read-only' | 'no-op' | 'targeted-fix' | 'summarization'
  >();
  const call = useRpc(evalsRpc);
  const [runs, setRuns] = useState<any[]>([]);
  const [selected, setSelected] = useState<string>();
  const [compareId, setCompareId] = useState<string>();
  const [status, setStatus] = useState<any>();
  const [report, setReport] = useState<any>();
  const [compareReport, setCompareReport] = useState<any>();
  const [showDetails, setShowDetails] = useState(false);
  const [error, setError] = useState<string>();
  const currentLimit =
    teamId === null
      ? 'Current Setup requires a Team. Synthetic Setup is available with No Team.'
      : !workspaceRoot || !sessionId
        ? 'Open a managed conversation with a Team to run Current Setup.'
        : undefined;
  const currentUnavailable = setup === 'current' && currentLimit !== undefined;
  const refresh = useCallback(async () => {
    try {
      const result = (await call({ action: 'list' })) as { runs: any[] };
      setRuns(result.runs);
      if (selected) {
        const current = (await call({ action: 'status', runId: selected })) as any;
        setStatus(current.summary);
        setReport(await call({ action: 'report', runId: selected }));
      }
      if (compareId) setCompareReport(await call({ action: 'report', runId: compareId }));
      setError(undefined);
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    }
  }, [call, compareId, selected]);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 1000);
    return () => clearInterval(timer);
  }, [refresh]);
  const start = async (
    preset: 'behavior' | 'audit' | 'bottlenecks' | 'full' | 'paseo-comparison',
    hosted = false,
  ) => {
    try {
      if (currentUnavailable) throw new Error(currentLimit);
      const fixedCases = preset === 'audit' || preset === 'paseo-comparison';
      const count = fixedCases ? 1 : Number(repetitions);
      if (!Number.isSafeInteger(count) || count < 1)
        throw new Error('Repetitions must be a positive integer.');
      const value = (await call({
        action: 'start',
        preset,
        ...(setup !== 'default' ? { setup } : {}),
        repetitions: count,
        ...(!fixedCases && scenario ? { scenario } : {}),
        ...(preset === 'paseo-comparison' ? { deterministicOnly: !hosted } : {}),
        ...(setup !== 'synthetic' && workspaceRoot ? { workspaceRoot } : {}),
        ...(setup !== 'synthetic' && sessionId && teamId ? { sessionId } : {}),
      })) as { runId: string };
      setSelected(value.runId);
      setReport(undefined);
      setShowDetails(false);
      await refresh();
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    }
  };
  const selectedRun = selected ?? runs[0]?.runId;
  return (
    <View style={{ gap: 12 }}>
      <Label theme={theme} heading>
        Agent Evals
      </Label>
      <Label theme={theme} muted>
        Interactive Plan approval is outside evaluation coverage.
      </Label>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        {(['default', 'current', 'synthetic'] as const).map((value) => (
          <Action
            key={value}
            theme={theme}
            title={
              {
                default: 'Use runtime default',
                current: 'Current Setup',
                synthetic: 'Synthetic Setup',
              }[value]
            }
            selected={setup === value}
            onPress={() => setSetup(value)}
          />
        ))}
        <Action
          theme={theme}
          title="Behavior Evaluation"
          disabled={currentUnavailable}
          onPress={() => void start('behavior')}
        />
        <Action
          theme={theme}
          title="Instruction Audit"
          disabled={currentUnavailable}
          onPress={() => void start('audit')}
        />
        <Action
          theme={theme}
          title="Bottleneck Attribution"
          disabled={currentUnavailable || scenario === 'summarization'}
          onPress={() => void start('bottlenecks')}
        />
        <Action
          theme={theme}
          title={scenario === 'summarization' ? 'Run full qualification' : 'Run all categories'}
          disabled={currentUnavailable}
          onPress={() => void start('full')}
        />
        <Action theme={theme} title="Refresh history" onPress={() => void refresh()} />
      </View>
      <Card theme={theme}>
        <Label theme={theme}>Paseo tool and instruction comparison</Label>
        <Label theme={theme} muted>
          Inspect which tools and guidance the four configurations expose. The optional hosted
          comparison uses @smol for up to three A/B/C attempts in 20 minutes.
        </Label>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          <Action
            theme={theme}
            title="Compare tools and guidance"
            disabled={currentUnavailable}
            onPress={() => void start('paseo-comparison')}
          />
          <Action
            theme={theme}
            title="Run hosted A/B/C"
            disabled={currentUnavailable}
            onPress={() => void start('paseo-comparison', true)}
          />
        </View>
      </Card>
      {currentUnavailable && (
        <Label theme={theme} muted>
          {currentLimit}
        </Label>
      )}
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        <Action
          theme={theme}
          title="All cases"
          selected={!scenario}
          onPress={() => setScenario(undefined)}
        />
        {(['read-only', 'no-op', 'targeted-fix', 'summarization'] as const).map((value) => (
          <Action
            key={value}
            theme={theme}
            title={value === 'summarization' ? 'Summarization only' : value}
            selected={scenario === value}
            onPress={() => setScenario(value)}
          />
        ))}
        <Label theme={theme}>Repetitions</Label>
        <TextInput
          accessibilityLabel="Repetitions"
          value={repetitions}
          onChangeText={setRepetitions}
          keyboardType="number-pad"
          style={{ color: theme.colors.foreground, borderWidth: 1, padding: 6, minWidth: 60 }}
        />
      </View>
      {error && (
        <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>
          {error}
        </Text>
      )}
      {status && (
        <Card theme={theme}>
          <Label
            theme={theme}
          >{`${status.setup} · ${status.teamSelection ?? 'Preparing team'} · ${status.preset} · ${status.repetitions} repetition(s) · ${status.status} · ${status.completed}/${status.total}`}</Label>
          <Label
            theme={theme}
            muted
          >{`${evalLabels[status.currentSuite] ?? 'Preparing'}${status.currentCase ? ` · ${status.currentCase}` : ''}`}</Label>
          {status.error && <Label theme={theme}>{status.error}</Label>}
          {status.summarizationQualification && (
            <Label theme={theme}>
              Summarization qualification · {status.summarizationQualification}
            </Label>
          )}
          {status.paseoComparisonQualification && (
            <Label theme={theme}>Paseo comparison · {status.paseoComparisonQualification}</Label>
          )}
          {status.status === 'running' && (
            <Action
              theme={theme}
              title="Cancel run"
              onPress={async () => {
                await call({ action: 'cancel', runId: selectedRun });
                await refresh();
              }}
            />
          )}
        </Card>
      )}
      <Label theme={theme}>Run history</Label>
      {runs.map((item) => (
        <View key={item.runId} style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          <Action
            theme={theme}
            title={`${item.setup} · ${item.teamSelection ?? 'Preparing team'} · ${item.preset} · ${item.status} · ${item.completed}/${item.total} · ${item.createdAt}`}
            selected={item.runId === selectedRun}
            onPress={() => {
              setSelected(item.runId);
              setStatus(item);
            }}
          />
          <Action
            theme={theme}
            title="Compare"
            selected={item.runId === compareId}
            disabled={item.status === 'running' || item.runId === selectedRun}
            onPress={() => setCompareId(compareId === item.runId ? undefined : item.runId)}
          />
        </View>
      ))}
      {report && compareReport && (
        <Card theme={theme}>
          <Label theme={theme}>Run comparison</Label>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 16 }}>
            {[report, compareReport].map((item, index) => (
              <View key={item.summary.runId} style={{ flex: 1, minWidth: 220, gap: 4 }}>
                <Label
                  theme={theme}
                >{`${index ? 'Compared' : 'Selected'} · ${item.summary.preset} · ${item.summary.status}`}</Label>
                {resultSummary(item).map((line) => (
                  <Label key={line} theme={theme} muted>
                    {line}
                  </Label>
                ))}
              </View>
            ))}
          </View>
        </Card>
      )}
      {report && (
        <Card theme={theme}>
          <Label theme={theme}>Results</Label>
          {(report.summary.limitations ?? []).map((limitation: string, index: number) => (
            <Label key={index} theme={theme} muted>
              {limitation}
            </Label>
          ))}
          {Object.entries(report.result?.results ?? {}).map(([name, value]: [string, any]) => {
            if (name === 'paseo-comparison')
              return (
                <View key={name} style={{ gap: 4 }}>
                  <Label theme={theme}>{evalLabels[name]}</Label>
                  <Label theme={theme} muted>
                    {hostedComparisonStatus(value)}
                  </Label>
                  <Label theme={theme} muted>
                    Instruction Audit · {value.findings?.length ?? 0} findings
                  </Label>
                  {value.hostedModel && (
                    <Label theme={theme} muted>
                      {value.hostedModel.provider}/{value.hostedModel.model} ·{' '}
                      {value.hostedModel.reasoning} reasoning
                    </Label>
                  )}
                  {(['A', 'B', 'C', 'D'] as const).map((arm) => {
                    const result = value.arms?.[arm];
                    if (!result) return null;
                    return (
                      <Label key={arm} theme={theme} muted>
                        {arm} · {result.audit?.manifests?.length ?? 0} manifests
                        {result.behavior &&
                          ` · Behavior Evaluation ${result.behavior.success ? 'passed' : (result.behavior.failureCategory ?? 'failed')}`}
                      </Label>
                    );
                  })}
                  {(value.findings ?? []).map(
                    (
                      finding: {
                        kind: string;
                        arm?: string;
                        detail: string;
                        action: string;
                      },
                      index: number,
                    ) => (
                      <Label key={index} theme={theme} muted>
                        {finding.arm ? `${finding.arm} · ` : ''}
                        {finding.kind === 'potential-conflict' ? 'Potential conflict. ' : ''}
                        {finding.detail} {finding.action}
                      </Label>
                    ),
                  )}
                  {(value.limitations ?? []).map((limitation: string, index: number) => (
                    <Label key={index} theme={theme} muted>
                      {limitation}
                    </Label>
                  ))}
                </View>
              );
            if (name === 'summarization')
              return (
                <View key={name} style={{ gap: 4 }}>
                  <Label theme={theme}>{evalLabels.summarization}</Label>
                  <Label theme={theme} muted>
                    {`${value.scope} · ${value.complete ? value.verdict : 'in progress'}`}
                  </Label>
                  {(value.blockers ?? []).map((blocker: string, index: number) => (
                    <Label key={index} theme={theme} muted>
                      {blocker}
                    </Label>
                  ))}
                  {(value.attempts ?? []).map((attempt: any) => (
                    <Label
                      key={`${attempt.id}-${attempt.input}-${attempt.attempt}`}
                      theme={theme}
                      muted
                    >
                      {`${attempt.id} · ${attempt.input} · attempt ${attempt.attempt} · ${attempt.verdict}${attempt.reason ? ` · ${attempt.reason}` : ''}`}
                    </Label>
                  ))}
                  {value.downstream && (
                    <Label theme={theme} muted>
                      {`Behavior Evaluation · downstream decision · ${value.downstream.verdict}`}
                    </Label>
                  )}
                  {(value.downstream?.cases ?? []).map((decision: any) => (
                    <Label key={decision.id} theme={theme} muted>
                      {`${decision.id} · expected ${decision.expected} · returned ${decision.candidate?.decision || 'unavailable'} · ${decision.verdict}`}
                    </Label>
                  ))}
                </View>
              );
            if (name === 'bottlenecks')
              return (
                <View key={name} style={{ gap: 4 }}>
                  <Label theme={theme}>Bottleneck Attribution</Label>
                  <Label
                    theme={theme}
                    muted
                  >{`${((value.totalElapsedMs ?? 0) / 1000).toFixed(2)}s total task time from the same executions`}</Label>
                  {Object.entries(value.timings ?? {}).map(([category, elapsed]) => (
                    <Label
                      key={category}
                      theme={theme}
                      muted
                    >{`${category}: ${(Number(elapsed) / 1000).toFixed(2)}s`}</Label>
                  ))}
                  <Label theme={theme} muted>
                    {value.note}
                  </Label>
                </View>
              );
            const tasks = Array.isArray(value) ? value : value?.tasks;
            const findings = value?.findings;
            const passed = Array.isArray(tasks)
              ? tasks.filter((task) => task.success).length
              : undefined;
            return (
              <View key={name} style={{ gap: 4, paddingVertical: 4 }}>
                <Label theme={theme}>{evalLabels[name] ?? name.replaceAll('-', ' ')}</Label>
                <Label theme={theme} muted>
                  {Array.isArray(tasks)
                    ? `${passed}/${tasks.length} behavior cases passed after retry`
                    : Array.isArray(findings)
                      ? `${findings.length} potential findings`
                      : 'Completed'}
                </Label>
                {Array.isArray(tasks) && (
                  <Label
                    theme={theme}
                    muted
                  >{`${(tasks.reduce((total: number, task: any) => total + (task.elapsedMs ?? 0), 0) / 1000).toFixed(2)}s total task time`}</Label>
                )}
                {(tasks ?? []).map((task: any, index: number) => (
                  <View key={`${task.scenario}-${task.repetition}-${index}`} style={{ gap: 4 }}>
                    <Label
                      theme={theme}
                    >{`${task.scenario} · ${(task.elapsedMs / 1000).toFixed(2)}s${task.pending ? ' · running' : ''}`}</Label>
                    {(task.attempts ?? []).map((attempt: any, attemptIndex: number) => (
                      <View key={attemptIndex} style={{ gap: 2 }}>
                        <Label
                          theme={theme}
                          muted
                        >{`${attempt.thinking} · ${(attempt.elapsedMs / 1000).toFixed(2)}s${attempt.failure ? ` · ${attempt.failure}` : ''}`}</Label>
                        {attempt.budget && (
                          <Label
                            theme={theme}
                            muted
                          >{`Safeguard ${(attempt.budget.timeoutMs / 1000).toFixed(2)}s · expected ${attempt.budget.expectedMs === null ? 'unknown' : `${(attempt.budget.expectedMs / 1000).toFixed(2)}s`} · ${attempt.budget.referenceRuns.join(', ') || 'no successful baseline yet'}`}</Label>
                        )}
                        {attempt.diagnostics && (
                          <Text selectable style={{ color: theme.colors.foreground }}>
                            {JSON.stringify(attempt.diagnostics, null, 2)}
                          </Text>
                        )}
                      </View>
                    ))}
                  </View>
                ))}
              </View>
            );
          })}
          <Action
            theme={theme}
            title={showDetails ? 'Hide structured data' : 'Show structured data'}
            onPress={() => setShowDetails((value) => !value)}
          />
          {showDetails && (
            <Text selectable style={{ color: theme.colors.foreground, fontFamily: 'monospace' }}>
              {JSON.stringify(report.result, null, 2)}
            </Text>
          )}
          <Action
            theme={theme}
            title="Delete selected run"
            onPress={async () => {
              await call({ action: 'delete', runId: selectedRun });
              setSelected(undefined);
              setStatus(undefined);
              setReport(undefined);
              setCompareId(undefined);
              setCompareReport(undefined);
              setRuns(((await call({ action: 'list' })) as { runs: any[] }).runs);
            }}
          />
        </Card>
      )}
    </View>
  );
}

export function InstructionAuditReportScreen(
  props: PluginScreenProps & { openCatalogScreen?: (input: PluginOpenScreenInput) => void },
) {
  const { theme, params } = props;
  const { workspaceId, runId, agentId } = params;
  const requestReport = useRpc(auditReportRpc);
  const [report, setReport] = useState<AuditReport | null>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!workspaceId || !runId) return;
    let active = true;
    setReport(undefined);
    setError(undefined);
    void requestReport({ workspaceId, runId, ...(agentId ? { agentId } : {}) }).then(
      (result) => {
        if (active) setReport(result);
      },
      (failure: unknown) => {
        if (active) setError(failure instanceof Error ? failure.message : String(failure));
      },
    );
    return () => {
      active = false;
    };
  }, [agentId, requestReport, runId, workspaceId]);

  const visible = report?.id === runId ? report : undefined;
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: props.layout.compact ? 12 : 20, gap: 12 }}
    >
      <Label theme={theme} heading>
        Instruction Audit report
      </Label>
      {visible && workspaceId ? (
        <>
          <Card theme={theme}>
            <Label theme={theme}>
              {visible.mode === 'manual' ? 'Manual' : 'Continuous'} · {visible.status}
            </Label>
            <Label theme={theme} muted>
              {new Date(visible.finishedAt).toLocaleString()}
              {visible.model ? ` · ${visible.model}` : ''}
            </Label>
            {visible.detail && <Label theme={theme}>{visible.detail}</Label>}
          </Card>
          {visible.catalog ? (
            <Card theme={theme}>
              <Label theme={theme} heading>
                Evaluated Catalog snapshot
              </Label>
              <Label theme={theme} muted>
                {visible.catalog.id} · Captured{' '}
                {new Date(visible.catalog.capturedAt).toLocaleString()}
                {visible.catalog.session?.agentId
                  ? ` · Agent ${visible.catalog.session.agentId}`
                  : ''}
              </Label>
              {props.openCatalogScreen && (
                <AuditCatalogButton
                  theme={theme}
                  label="Inspect evaluated Catalog instructions"
                  scope={visible.catalog.scope}
                  snapshot={visible.catalog}
                  openScreen={props.openCatalogScreen}
                  testID={`ltcook-instruction-audit-catalog-${visible.catalog.id}`}
                />
              )}
            </Card>
          ) : (
            <Label theme={theme} muted>
              This report did not retain a Catalog snapshot reference.
            </Label>
          )}
          {visible.coverage.length > 0 && (
            <Card theme={theme}>
              <Label theme={theme}>Coverage</Label>
              {visible.coverage.map(({ category, status, detail }, index) => (
                <Label key={`${category}:${index}`} theme={theme}>
                  {category} · {status.replace('-', ' ')} · {detail}
                </Label>
              ))}
            </Card>
          )}
          {visible.findings.length ? (
            <AuditFindings
              key={`${workspaceId}:${runId}`}
              theme={theme}
              workspaceId={workspaceId}
              agentId={agentId}
              findings={visible.findings}
              openFile={auditSourceNavigation(props)}
              catalog={visible.catalog}
              openScreen={props.openCatalogScreen}
            />
          ) : (
            <Label theme={theme} muted>
              No findings in this report.
            </Label>
          )}
        </>
      ) : (
        <Label theme={theme} muted>
          {error ??
            (!workspaceId || !runId || report === null
              ? 'Instruction Audit report unavailable.'
              : 'Loading audit report…')}
        </Label>
      )}
    </ScrollView>
  );
}
