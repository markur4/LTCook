import { attributeEvaluationTrace } from './attribution.js';
import {
  paseoComparisonArms,
  paseoComparisonLiveArms,
  paseoComparisonLiveLimitMs,
  type PaseoComparisonArm,
  type PaseoComparisonCapture,
  type PaseoComparisonManifest,
  type PaseoComparisonQualification,
} from './contracts.js';
import {
  comparePaseoManifests,
  publicComparisonManifest,
  type PaseoAuditFinding,
} from './instruction-audit.js';
import { sanitizeEvaluationText } from './diagnostics.js';
import type { EvaluationResult } from './runner.js';
import type { EvalBudget, EvalProgress, EvalTimingIdentity } from './service.js';

type HostedProfile = { provider: string; model: string; reasoning: string };

type RecordedArm = {
  audit?: ReturnType<typeof recordCapture>;
  behavior?: ReturnType<typeof recordBehavior>;
};

type PaseoComparisonReport = {
  verdict: PaseoComparisonQualification;
  liveStatus: 'not-requested' | 'pending' | 'complete';
  hostedAttempts: number;
  hostedModel?: HostedProfile;
  arms: Partial<Record<PaseoComparisonArm, RecordedArm>>;
  findings: PaseoAuditFinding[];
  sharedStatus: Array<{
    arm: 'B' | 'D';
    observation?: PaseoComparisonCapture['observations'][number];
  }>;
  wrapperCleanup?: PaseoComparisonCapture['observations'][number];
  limitations: string[];
};

type RunCase<Hosted extends HostedProfile> = (input: {
  arm: PaseoComparisonArm;
  mode: 'capture' | 'hosted';
  timeoutMs: number;
  signal: AbortSignal;
  hosted?: Hosted;
  expectedManifests?: PaseoComparisonManifest[];
}) => Promise<EvaluationResult>;

const bootstrapBudget: EvalBudget = { timeoutMs: 120_000, referenceRuns: [], expectedMs: null };

function failureMessage(error: unknown) {
  return sanitizeEvaluationText(error instanceof Error ? error.message : 'Evaluation failed').slice(
    0,
    300,
  );
}

function recordCapture(result: EvaluationResult) {
  return {
    success: result.success,
    ...(result.failure ? { failure: result.failure } : {}),
    ...(result.failureCategory ? { failureCategory: result.failureCategory } : {}),
    ...(result.diagnostics ? { diagnostics: result.diagnostics } : {}),
    elapsedMs: result.elapsedMs,
    manifests: result.comparison?.manifests.map(publicComparisonManifest) ?? [],
    observations: result.comparison?.observations ?? [],
    limitations: result.limitations ?? [],
  };
}

function recordBehavior(result: EvaluationResult, budget: EvalBudget) {
  return {
    ...recordCapture(result),
    budget,
    timings: attributeEvaluationTrace(result.trace.traceEvents),
    toolCalls: result.toolCalls,
    delegations: result.delegations,
  };
}

function qualification(findings: readonly PaseoAuditFinding[]): PaseoComparisonQualification {
  if (findings.some(({ kind }) => kind === 'control')) return 'failed';
  return findings.some(({ kind }) => kind === 'coverage') ? 'blocked' : 'passed';
}

/** Run all four Instruction Audit arms, then at most one matched hosted workflow per A/B/C. */
export async function evaluatePaseoComparison<Hosted extends HostedProfile>(input: {
  run: RunCase<Hosted>;
  prepareHosted(signal: AbortSignal): Promise<Hosted>;
  deterministicOnly: boolean;
  signal: AbortSignal;
  progress(event: EvalProgress): void;
  checkpoint(report: PaseoComparisonReport): Promise<void>;
  traceEvents: unknown[];
  budget?(identity: EvalTimingIdentity): EvalBudget;
}) {
  const captures: Partial<Record<PaseoComparisonArm, PaseoComparisonCapture>> = {};
  const report: PaseoComparisonReport = {
    verdict: 'blocked',
    liveStatus: input.deterministicOnly ? 'not-requested' : 'pending',
    hostedAttempts: 0,
    arms: {},
    findings: [],
    sharedStatus: [],
    limitations: [
      'Exact manifests cover native Pi requests in the disposable setup. Ordinary Paseo Codex and independent Codex do not expose an equivalent effective prompt and tool catalog to this runner.',
      'Behavior findings are descriptive for one matched scenario and one workflow execution per arm.',
    ],
  };
  let completed = 0;
  const execute = async (request: Parameters<RunCase<Hosted>>[0]): Promise<EvaluationResult> => {
    try {
      request.signal.throwIfAborted();
      return await input.run(request);
    } catch (error) {
      return {
        success: false,
        failureCategory: input.signal.aborted
          ? 'cancelled'
          : request.signal.aborted
            ? 'limits'
            : 'runtime',
        failure: failureMessage(error),
        elapsedMs: 0,
        toolCalls: 0,
        instructions: { resources: [] },
        trace: { traceEvents: [] },
      };
    }
  };
  const suite = 'paseo-instruction-audit';
  input.progress({ event: 'suite.started', suite, completed });
  for (const arm of paseoComparisonArms) {
    if (input.signal.aborted) break;
    input.progress({ event: 'case.started', suite, case: arm, completed });
    const result = await execute({
      arm,
      mode: 'capture',
      timeoutMs: bootstrapBudget.timeoutMs,
      signal: AbortSignal.any([input.signal, AbortSignal.timeout(bootstrapBudget.timeoutMs)]),
    });
    report.arms[arm] = { audit: recordCapture(result) };
    if (result.comparison?.arm === arm && result.comparison.mode === 'capture')
      captures[arm] = result.comparison;
    if (!result.success)
      report.findings.push({
        kind: 'coverage',
        arm,
        detail: 'The deterministic native capture did not complete.',
        action: 'Read this arm’s saved diagnostics before using the comparison.',
      });
    input.progress({
      event: result.success ? 'case.completed' : 'case.failed',
      suite,
      case: arm,
      completed: ++completed,
    });
    await input.checkpoint(report);
  }

  const audited = comparePaseoManifests(captures);
  report.findings.push(...audited.findings);
  const observed = (arm: PaseoComparisonArm, id: string) =>
    captures[arm]?.observations.find((observation) => observation.id === id);
  report.sharedStatus = [
    { arm: 'B', observation: observed('B', 'native-agent-status') },
    { arm: 'D', observation: observed('D', 'scoped-agent-status') },
  ];
  report.wrapperCleanup = observed('D', 'wrapper-cleanup');
  for (const { arm, observation } of report.sharedStatus)
    if (observation?.verdict !== 'passed')
      report.findings.push({
        arm,
        kind: observation?.verdict === 'failed' ? 'control' : 'coverage',
        detail: 'The shared agent-status operation was not qualified in this arm.',
        action: 'Check the native lookup or scoped wrapper against a bound Team agent.',
      });
  if (report.wrapperCleanup?.verdict !== 'passed')
    report.findings.push({
      arm: 'D',
      kind: report.wrapperCleanup?.verdict === 'failed' ? 'control' : 'coverage',
      detail: 'The wrapper-specific cleanup policy was not qualified.',
      action: 'Inspect the independent cleanup and authorization regression evidence.',
    });

  const deterministicVerdict = qualification(report.findings);
  const liveControls = qualification(report.findings.filter(({ arm }) => arm !== 'D'));
  report.verdict =
    input.deterministicOnly || deterministicVerdict === 'failed' ? deterministicVerdict : 'blocked';
  await input.checkpoint(report);
  if (input.deterministicOnly || liveControls !== 'passed' || input.signal.aborted) return report;

  // > The hosted limit covers preparation and the three attempts. No retries or fallbacks.
  const liveStarted = performance.now();
  const liveSignal = AbortSignal.any([
    input.signal,
    AbortSignal.timeout(paseoComparisonLiveLimitMs),
  ]);
  let hosted: Hosted;
  try {
    hosted = await input.prepareHosted(liveSignal);
    report.hostedModel = {
      provider: hosted.provider,
      model: hosted.model,
      reasoning: hosted.reasoning,
    };
  } catch (error) {
    report.limitations.push(
      `Hosted preparation blocked the matched workflow. ${failureMessage(error)}`,
    );
    report.verdict = deterministicVerdict === 'failed' ? 'failed' : 'blocked';
    await input.checkpoint(report);
    return report;
  }

  const liveSuite = 'paseo-behavior';
  input.progress({ event: 'suite.started', suite: liveSuite, completed });
  let observedOutcomes = 0;
  let behavioralFailures = 0;
  for (const arm of paseoComparisonLiveArms) {
    if (liveSignal.aborted) break;
    const remainingMs = Math.floor(paseoComparisonLiveLimitMs - (performance.now() - liveStarted));
    if (remainingMs <= 0) break;
    // > Hosted inference hardware is unobservable, so the existing safeguard uses its bootstrap.
    const allowance =
      input.budget?.({
        scenario: `paseo-comparison:${arm}`,
        thinking: 'high',
        provenanceKey: `unverified:${hosted.provider}/${hosted.model}`,
      }) ?? bootstrapBudget;
    const timeoutMs = Math.min(remainingMs, allowance.timeoutMs);
    const attemptSignal = AbortSignal.any([liveSignal, AbortSignal.timeout(timeoutMs)]);
    input.progress({ event: 'case.started', suite: liveSuite, case: arm, completed });
    report.hostedAttempts++;
    await input.checkpoint(report);
    const result = await execute({
      arm,
      mode: 'hosted',
      timeoutMs,
      signal: attemptSignal,
      hosted,
      expectedManifests: audited.references[arm],
    });
    input.traceEvents.push(...result.trace.traceEvents);
    report.arms[arm] = {
      ...report.arms[arm],
      behavior: recordBehavior(result, { ...allowance, timeoutMs }),
    };
    const matchingCapture = result.comparison?.arm === arm && result.comparison.mode === 'hosted';
    if (
      matchingCapture &&
      (result.success || ['criteria', 'tool'].includes(result.failureCategory ?? ''))
    ) {
      observedOutcomes++;
      if (!result.success) behavioralFailures++;
    }
    input.progress({
      event: result.success ? 'case.completed' : 'case.failed',
      suite: liveSuite,
      case: arm,
      completed: ++completed,
    });
    await input.checkpoint(report);
  }
  if (observedOutcomes === paseoComparisonLiveArms.length) report.liveStatus = 'complete';
  else
    report.limitations.push(
      'At least one hosted arm has no complete behavioral outcome. The matched behavioral conclusion remains pending.',
    );
  report.verdict =
    deterministicVerdict === 'failed' || behavioralFailures
      ? 'failed'
      : report.liveStatus === 'pending'
        ? 'blocked'
        : deterministicVerdict;
  await input.checkpoint(report);
  return report;
}
