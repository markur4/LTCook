import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { loadTeam } from '../integrations/team-loader.js';
import { Telemetry } from '../diagnostics/telemetry.js';
import type { EvalBudget, EvalEngine, EvalOutput } from './service.js';
import { evaluationCaseCount, summarizationScope } from './contracts.js';
import { residentGpuModel } from './gpu-admission.js';
import {
  completeHostedInstructionAudit,
  prepareRoutineHostedRelay,
  type StartHostedEvaluationRelay,
} from './paseo-hosted.js';
import { resolveModel } from '../models/aliases.js';
import { captureSummarizationCode, evaluateSummarization } from './summarization.js';
import { ollamaEndpoint, type OllamaSettings } from '../integrations/ollama.js';
import { staticAudit } from './instruction-audit.js';
import { analyzeInstructions } from '../services/instruction-audit/analyzer.js';
import { evaluatePaseoComparison } from './paseo-comparison.js';
import { attributeEvaluationTrace } from './attribution.js';
import { AgentRuntimeCommandInputSchema } from '../workflow-api/commands.js';
import {
  assertEvaluationSandbox,
  preparePaseoHostedModel,
  runTask,
  runHostedEvaluationTask,
  type Scenario,
  type EvaluationResult,
} from './runner.js';
import {
  copyGuidance,
  EVAL_MODEL,
  HOSTED_EVALUATION,
  EVAL_CONTEXT_WINDOW,
  EVAL_COMPACTION,
  EVAL_MODEL_COMPAT,
  EVAL_MAX_OUTPUT_TOKENS,
  EVALUATION_EXECUTION_CONTEXT,
  FIXTURE_REVISION,
  hash,
  prepareEvaluationCase,
  resolveEvaluationContext,
  snapshotWorkspace,
  type EvaluationContext,
} from './setup.js';

const SCENARIOS: Scenario[] = ['read-only', 'no-op', 'targeted-fix'];
const ENDPOINT = 'http://127.0.0.1:11434';
const PASEO_FIXTURE_REVISION = 'paseo-comparison-v1';
type EngineOptions = {
  resources: string;
  appRoot?: string;
  nodeExecutable?: string;
  python?: string;
  teamSelection?: string;
  context?: EvaluationContext;
  endpoint?: string;
  summarization?: OllamaSettings;
  prepareHostedRelay?: typeof prepareRoutineHostedRelay;
  gpuModel?: typeof residentGpuModel;
  localInferenceEnabled?: boolean;
  prepareModel?: NonNullable<OllamaSettings['prepareModel']>;
};

function nativeNodeExecutable(configured: string | undefined): string {
  const executable =
    configured ??
    process.env.LTCOOK_NODE_EXECUTABLE ??
    spawnSync('node', ['-p', 'process.execPath'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH },
      timeout: 5000,
    }).stdout?.trim();
  if (!executable) throw new Error('The native Node executable is unavailable for evaluation.');
  return executable;
}

async function paseoBuildFingerprint(appRoot: string) {
  const inputs = [
    'runtime/dist/evals/worker.js',
    'runtime/dist/integrations/pi-rpc.js',
    'runtime/dist/paseo-plugin/index.server.ts',
    'runtime/resources/catalog.json',
    'node_modules/@getpaseo/server/package.json',
  ];
  const digests = await Promise.all(
    inputs.map(async (file) => hash(await readFile(path.join(appRoot, file)))),
  );
  return hash(JSON.stringify(digests));
}

async function completeLocalInstructionAudit(
  endpoint: string,
  { systemPrompt, userPrompt }: { systemPrompt: string; userPrompt: string },
  signal: AbortSignal,
): Promise<string> {
  const response = await fetch(`${endpoint}/api/chat`, {
    method: 'POST',
    signal: signal as NonNullable<Parameters<typeof fetch>[1]>['signal'],
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: EVAL_MODEL,
      stream: false,
      think: false,
      options: { num_ctx: EVAL_CONTEXT_WINDOW },
      format: 'json',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    }),
  });
  if (!response.ok) {
    const payload: unknown = await response.json().catch(() => null);
    const detail =
      payload &&
      typeof payload === 'object' &&
      'error' in payload &&
      typeof payload.error === 'string'
        ? payload.error.slice(0, 500)
        : response.statusText;
    throw new Error(`Local semantic audit failed (${response.status}): ${detail}`);
  }
  const payload = (await response.json()) as { message?: { content?: string } };
  return payload.message?.content ?? '{}';
}

type EvaluationAttempt = Omit<EvaluationResult, 'trace'> & {
  failureCategory?: string;
  thinking: 'off' | 'low' | 'high';
  model: string;
  budget: EvalBudget;
};

/** One engine shared by CLI and Paseo; setup preparation never selects a separate execution path. */
export function createEvalEngine(options: EngineOptions): EvalEngine {
  const summarizationCode = captureSummarizationCode();
  return async ({
    preset,
    setup,
    staticOnly,
    workspaceRoot,
    teamSelection,
    environmentOverrides,
    limitations = [],
    runDirectory,
    signal,
    progress,
    repetitions = 1,
    scenario: selectedScenario,
    summarizationGrader,
    deterministicOnly = preset === 'paseo-comparison',
    checkpoint,
    budget,
    learned,
    timingHardware,
  }) => {
    const temporary = await mkdtemp(path.join(runDirectory, '.execution-'));
    const source = path.join(temporary, 'source');
    const guidance = path.join(temporary, 'guidance');
    const results: Record<string, unknown> = {};
    const metadata: NonNullable<EvalOutput['metadata']> & {
      limitations: string[];
      provenance: Record<string, unknown>;
    } = { limitations: [...limitations], provenance: {} };
    const traceEvents: unknown[] = [];
    let completed = 0;
    let total = evaluationCaseCount({
      preset,
      setup,
      staticOnly,
      repetitions,
      scenario: selectedScenario,
      deterministicOnly,
    });
    const flush = async () =>
      checkpoint?.({
        result: { preset, setup, repetitions, results },
        trace: { traceEvents },
        metadata,
      });
    try {
      signal.throwIfAborted();
      const localEnabled = options.localInferenceEnabled !== false;
      const gpuModel: typeof residentGpuModel = (endpoint, model, signal, contextWindow) =>
        localEnabled
          ? (options.gpuModel ?? residentGpuModel)(
              endpoint,
              model,
              signal,
              contextWindow,
              undefined,
              options.prepareModel,
            )
          : Promise.resolve(undefined);
      const suite = 'summarization';
      const scope = summarizationScope({ preset, scenario: selectedScenario });
      const summarySettings = options.summarization;
      const runSummary =
        scope &&
        localEnabled &&
        (selectedScenario === 'summarization' ||
          (summarySettings &&
            (await gpuModel(summarySettings.endpoint, summarySettings.model, signal)) &&
            (await gpuModel(summarySettings.endpoint, EVAL_MODEL, signal, EVAL_CONTEXT_WINDOW))));
      if (scope && !runSummary) {
        const reason = !localEnabled
          ? 'Local LLM inference is disabled by installation policy.'
          : 'Local summarization qualification requires usable GPU inference in routine runs. Run the explicitly local summarization case separately.';
        results.summarization = { deferred: true, reason };
        metadata.limitations.push(reason);
        total--;
      }
      if (selectedScenario === 'summarization' && !localEnabled) {
        await flush();
        return {
          result: { preset, setup, results },
          trace: { traceEvents },
          metadata,
          pending: true,
        };
      }
      if (scope && runSummary) {
        progress({ event: 'suite.started', suite, completed, total });
        if (selectedScenario === 'summarization' && summarySettings && options.prepareModel) {
          await options.prepareModel(summarySettings.endpoint, summarySettings.model, signal);
          if (summarizationGrader !== HOSTED_EVALUATION.model)
            await options.prepareModel(summarySettings.endpoint, EVAL_MODEL, signal);
        }
        const report = await evaluateSummarization({
          scope,
          code: summarizationCode,
          settings: options.summarization,
          summarizationGrader,
          directory: path.join(temporary, 'summarization'),
          signal,
          async onProgress(candidate, current) {
            results.summarization = candidate;
            if (current)
              progress({ event: 'case.started', suite, case: current, completed, total });
            await flush();
          },
        });
        results.summarization = report;
        metadata.summarizationQualification = report.verdict;
        completed++;
        progress({
          event: report.verdict === 'failed' ? 'case.failed' : 'case.completed',
          suite,
          case: 'Qualification · ' + report.verdict,
          completed,
          total,
          metadata,
        });
        await flush();
        if (selectedScenario === 'summarization')
          return { result: { preset, setup, results }, trace: { traceEvents }, metadata };
      }
      const context =
        options.context ??
        resolveEvaluationContext({
          python: options.python ?? process.env.LTCOOK_PYTHON ?? '',
          setup,
          workspaceRoot,
          environmentOverrides,
          teamSelection:
            teamSelection ?? options.teamSelection ?? process.env.LTCOOK_TEAM ?? 'default-minimal',
        });
      const team = await loadTeam(context.teamSelection, options.appRoot);
      const appRoot = options.appRoot ?? path.resolve(options.resources, '../..');
      const endpoint = options.endpoint ?? ENDPOINT;
      const paseoComparison = preset === 'paseo-comparison';
      const fixtureRevision = paseoComparison ? PASEO_FIXTURE_REVISION : FIXTURE_REVISION;
      Object.assign(metadata, {
        teamSelection: context.teamSelection,
        fixtureRevision,
        limitations: [
          ...metadata.limitations,
          ...context.limitations,
          'Interactive Plan approval is outside evaluation coverage.',
          ...(paseoComparison
            ? ['The comparison uses disposable pinned Paseo hosts and full native Pi instructions.']
            : [
                setup === 'current'
                  ? 'Current Setup uses the selected workspace snapshot and guidance. Hosted fallback remains pending without applicable workspace authorization.'
                  : 'Synthetic Setup uses the packaged fixture.',
              ]),
          'Filesystem confinement preserves configured network behavior and does not prevent network side effects.',
          'User executable Pi extensions and authenticated integrations are not exercised.',
          'The snapshot has an independent Git index without original history, remotes or hooks.',
          'Nested repositories/submodules and symbolic links are excluded from snapshots.',
        ],
        provenance: {} as Record<string, unknown>,
      });
      const files = await snapshotWorkspace(
        setup === 'current' ? workspaceRoot : undefined,
        source,
      );
      const guidanceFiles = await copyGuidance(
        setup === 'current' ? context.guidanceDirectory : '',
        guidance,
        setup === 'current' ? context.sharedSkillsDirectory : '',
      );
      metadata.provenance = {
        workspace:
          setup === 'synthetic'
            ? 'packaged-fixture'
            : workspaceRoot
              ? 'registered-workspace-snapshot'
              : 'global-configuration',
        files,
        guidanceFiles,
        evaluationExecutionContextSha256: hash(EVALUATION_EXECUTION_CONTEXT),
        configurationSha256: hash(
          JSON.stringify({
            team: context.teamSelection,
            web: context.webConfiguration,
            modelPolicy: paseoComparison
              ? deterministicOnly
                ? 'scripted'
                : '@smol'
              : 'gpu-or-authorized-hosted',
            limits: { timeoutMs: 120000, toolCalls: 64 },
            compaction: EVAL_COMPACTION,
            ...(!paseoComparison || deterministicOnly
              ? { modelCompat: EVAL_MODEL_COMPAT, maxOutputTokens: EVAL_MAX_OUTPUT_TOKENS }
              : {}),
          }),
        ),
        fixtureRevision,
      };
      progress({ event: 'suite.started', suite: 'preparation', completed, total, metadata });
      const inventory = await staticAudit({
        team,
        workspace: source,
        guidance,
        resources: options.resources,
      });
      if (paseoComparison) {
        results.static = inventory;
        await flush();
        assertEvaluationSandbox();
        const nodeExecutable = nativeNodeExecutable(options.nodeExecutable);
        const buildSha256 = await paseoBuildFingerprint(appRoot);
        metadata.provenance.paseoBuildSha256 = buildSha256;
        const report = await evaluatePaseoComparison({
          deterministicOnly,
          signal,
          traceEvents,
          budget,
          progress(event) {
            if (event.completed !== undefined) completed = event.completed;
            progress({ ...event, total });
          },
          async checkpoint(candidate) {
            results['paseo-comparison'] = candidate;
            metadata.paseoComparisonQualification = candidate.verdict;
            if (candidate.hostedModel)
              metadata.model = `${candidate.hostedModel.provider}/${candidate.hostedModel.model}`;
            await flush();
          },
          prepareHosted(attemptSignal) {
            const smol = resolveModel(
              'smol',
              {
                LTCOOK_MODEL_SMOL:
                  context.smolModel ??
                  (setup === 'synthetic' ? process.env.LTCOOK_MODEL_SMOL : undefined),
              },
              { sessionReasoning: 'high' },
            );
            return preparePaseoHostedModel(smol, attemptSignal);
          },
          async run({ arm, mode, timeoutMs, signal: attemptSignal, hosted, expectedManifests }) {
            const started = performance.now();
            if ((await paseoBuildFingerprint(appRoot)) !== buildSha256)
              throw new Error('The installed evaluation build changed during this comparison.');
            const remainingMs = () => timeoutMs - (performance.now() - started);
            const directory = await mkdtemp(path.join(temporary, `paseo-${arm.toLowerCase()}-`));
            try {
              await prepareEvaluationCase({
                source,
                guidance,
                directory,
                signal: attemptSignal,
                remainingMs,
              });
              return await runTask(
                {
                  directory,
                  appRoot,
                  nodeExecutable,
                  teamSelection: context.teamSelection,
                  arm: 'complete',
                  scenario: 'read-only',
                  thinking: 'off',
                  endpoint,
                  webConfiguration: context.webConfiguration,
                  timeoutMs: Math.max(1, remainingMs()),
                  comparison: { arm, mode, ...(expectedManifests ? { expectedManifests } : {}) },
                },
                attemptSignal,
                hosted,
              );
            } finally {
              await rm(directory, { recursive: true, force: true });
            }
          },
        });
        metadata.limitations.push(...report.limitations);
        return {
          result: { preset, setup, repetitions, results },
          trace: { traceEvents },
          metadata,
        };
      }
      if (['audit', 'full', 'quick'].includes(preset)) {
        progress({ event: 'suite.started', suite: 'instruction-static', completed, total });
        results.static = inventory;
        completed++;
        progress({
          event: 'case.completed',
          suite: 'instruction-static',
          case: 'loaded resource inventory',
          completed,
          total,
        });
      }
      await flush();
      if (staticOnly) return { result: { preset, setup, results }, trace: null, metadata };
      const modelDigest = await gpuModel(endpoint, EVAL_MODEL, signal, EVAL_CONTEXT_WINDOW);
      const localEndpoint = modelDigest ? ollamaEndpoint(endpoint).origin : endpoint;
      let hosted: StartHostedEvaluationRelay | undefined;
      let hostedUnavailable: string | undefined;
      const prepareHosted = async () => {
        if (hosted || hostedUnavailable) return hosted;
        if (setup !== 'synthetic') {
          hostedUnavailable =
            'Current Setup may include workspace files and user guidance. No applicable hosted authorization is available for this normal evaluation route.';
          return;
        }
        try {
          hosted = await (options.prepareHostedRelay ?? prepareRoutineHostedRelay)(signal);
        } catch (error) {
          signal.throwIfAborted();
          hostedUnavailable = error instanceof Error ? error.message : 'Hosted preparation failed.';
        }
        return hosted;
      };
      if (!modelDigest) {
        if (!(await prepareHosted())) {
          const reason = hostedUnavailable ?? 'No eligible hosted inference route was available.';
          results[preset === 'audit' ? 'semantic' : 'behavior'] = { pending: true, reason };
          metadata.limitations.push(reason);
          await flush();
          return {
            result: { preset, setup, results },
            trace: { traceEvents },
            metadata,
            pending: true,
          };
        }
      }
      metadata.model = hosted
        ? `${HOSTED_EVALUATION.provider}/${HOSTED_EVALUATION.model}`
        : EVAL_MODEL;
      assertEvaluationSandbox();
      const nodeExecutable = nativeNodeExecutable(options.nodeExecutable);
      const provenanceKey = `${timingHardware && modelDigest ? '' : 'unverified:'}${hash(
        JSON.stringify({
          setup,
          team: team.definition,
          configuration: metadata.provenance,
          resources: inventory.resources,
          modelDigest: modelDigest ?? null,
          toolSchema: AgentRuntimeCommandInputSchema,
          hardware: timingHardware ?? null,
        }),
      )}`;
      Object.assign(metadata.provenance, {
        modelDigest: modelDigest ?? null,
        timingHardware: timingHardware ?? 'unverified',
        timingProvenanceKey: provenanceKey,
      });
      if (!timingHardware)
        metadata.limitations.push(
          'Inference hardware is unverified; successful history from another run is not reused.',
        );
      const run = async (
        scenario: Scenario,
        thinking: 'off' | 'low',
        onMeasured: (attempt: EvaluationAttempt) => Promise<void>,
        useHosted?: StartHostedEvaluationRelay,
      ): Promise<EvaluationAttempt> => {
        signal.throwIfAborted();
        const reportedThinking = useHosted ? HOSTED_EVALUATION.reasoning : thinking;
        const identity = {
          scenario,
          thinking: reportedThinking,
          provenanceKey: useHosted
            ? `unverified:${HOSTED_EVALUATION.model}:${provenanceKey}`
            : provenanceKey,
        };
        const allowance = budget?.(identity) ?? {
          timeoutMs: 120000,
          referenceRuns: [],
          expectedMs: null,
        };
        const attemptSignal = AbortSignal.any([
          signal,
          AbortSignal.timeout(Math.ceil(allowance.timeoutMs)),
        ]);
        const started = performance.now();
        const directory = await mkdtemp(path.join(temporary, 'case-'));
        let value: EvaluationResult & { failureCategory?: string };
        try {
          await prepareEvaluationCase({
            source,
            guidance,
            directory,
            signal: attemptSignal,
            remainingMs: () => allowance.timeoutMs - (performance.now() - started),
          });
          const job = {
            directory,
            appRoot,
            nodeExecutable,
            teamSelection: context.teamSelection,
            arm: 'complete' as const,
            scenario,
            thinking,
            endpoint: localEndpoint,
            timeoutMs: Math.max(1, allowance.timeoutMs - (performance.now() - started)),
            webConfiguration: context.webConfiguration,
          };
          value = useHosted
            ? await runHostedEvaluationTask(job, attemptSignal, useHosted)
            : await runTask(job, attemptSignal);
          if (attemptSignal.aborted && !signal.aborted) {
            value = {
              ...value,
              success: false,
              failureCategory: 'limits',
              failure: 'Case exceeded its history-based safeguard',
            };
          }
        } catch (error) {
          value = {
            success: false,
            failureCategory: signal.aborted
              ? 'cancelled'
              : attemptSignal.aborted
                ? 'limits'
                : 'runtime',
            failure: error instanceof Error ? error.message : 'Evaluation execution failed',
            elapsedMs: 0,
            toolCalls: 0,
            instructions: { resources: [] },
            trace: { traceEvents: [] },
          };
        }
        traceEvents.push(...value.trace.traceEvents);
        const { trace: _trace, ...measured } = value;
        const attempt = {
          ...measured,
          elapsedMs: performance.now() - started,
          thinking: reportedThinking,
          model: useHosted
            ? `${HOSTED_EVALUATION.provider}/${HOSTED_EVALUATION.model}`
            : EVAL_MODEL,
          budget: allowance,
        };
        try {
          await onMeasured(attempt);
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
        attempt.elapsedMs = performance.now() - started;
        if (attemptSignal.aborted) {
          attempt.success = false;
          attempt.failureCategory = signal.aborted ? 'cancelled' : 'limits';
          attempt.failure = signal.aborted
            ? 'Evaluation cancelled'
            : 'Case exceeded its history-based safeguard';
        }
        await learned?.(identity, { elapsedMs: attempt.elapsedMs, success: attempt.success });
        return attempt;
      };
      let semanticPending = false;
      const auditPrompt = async (sample: Awaited<ReturnType<typeof run>>) => {
        const hostedAudit =
          setup === 'synthetic' && sample.model !== EVAL_MODEL ? hosted : undefined;
        if (!hostedAudit && (!modelDigest || sample.model !== EVAL_MODEL)) {
          const reason =
            'Semantic Instruction Audit has no authorized inference route for this effective prompt.';
          results.semantic = { pending: true, reason };
          metadata.limitations.push(reason);
          semanticPending = true;
          await flush();
          return;
        }
        progress({ event: 'suite.started', suite: 'instruction-semantic', completed, total });
        results.semantic = {
          capture: sample,
          findings: [],
          classification: 'suggestions-requiring-review',
        };
        await flush();
        signal.throwIfAborted();
        const effectivePrompt = sample.instructions.effectivePrompt;
        if (!effectivePrompt)
          throw new Error('Native Pi did not expose an effective prompt for semantic audit.');
        const promptSha256 = hash(effectivePrompt);
        let findings: unknown[] = [];
        const semanticTrace = path.join(temporary, 'semantic.trace.json');
        const semanticTelemetry = new Telemetry(
          path.join(temporary, 'semantic.jsonl'),
          semanticTrace,
        );
        const attempts: Array<{
          chunk: number;
          thinking: 'off' | 'high';
          elapsedMs: number;
          success: boolean;
          failure?: string;
          budget: { timeoutMs: number; referenceRuns: string[]; expectedMs: number | null };
        }> = [];
        let exportedEvents = 0;
        const analysis = await analyzeInstructions({
          inventory: {
            revision: promptSha256,
            complete: true,
            coverage: [],
            sources: [
              {
                id: 'effective-pi',
                rootId: 'capture',
                path: 'Effective Pi instructions',
                kind: 'rule',
                scope: { harnesses: ['pi'] },
                applicability: 'applies',
                hash: promptSha256,
                text: effectivePrompt,
                observations: [],
              },
            ],
          },
          signal,
          complete: async ({ systemPrompt, userPrompt }, auditSignal) => {
            signal.throwIfAborted();
            const requestNumber = attempts.length + 1;
            const identity = {
              scenario: `instruction-semantic:${requestNumber}`,
              thinking: hostedAudit ? HOSTED_EVALUATION.reasoning : ('off' as const),
              provenanceKey: hostedAudit
                ? `unverified:${HOSTED_EVALUATION.model}:${provenanceKey}`
                : provenanceKey,
            };
            const allowance = budget?.(identity) ?? {
              timeoutMs: 120000,
              referenceRuns: [],
              expectedMs: null,
            };
            const attempt: (typeof attempts)[number] = {
              chunk: requestNumber,
              thinking: identity.thinking,
              elapsedMs: 0,
              success: false,
              budget: allowance,
            };
            attempts.push(attempt);
            const started = performance.now();
            const span = semanticTelemetry.begin('model.semantic-audit');
            try {
              const content = hostedAudit
                ? await completeHostedInstructionAudit(
                    hostedAudit,
                    { systemPrompt, userPrompt },
                    AbortSignal.any([signal, auditSignal]),
                    allowance.timeoutMs,
                  )
                : await completeLocalInstructionAudit(
                    localEndpoint,
                    { systemPrompt, userPrompt },
                    AbortSignal.any([
                      signal,
                      auditSignal,
                      AbortSignal.timeout(Math.ceil(allowance.timeoutMs)),
                    ]),
                  );
              const generated: unknown = JSON.parse(content);
              if (
                !generated ||
                typeof generated !== 'object' ||
                !('results' in generated) ||
                !Array.isArray(generated.results)
              )
                throw new Error('Semantic audit returned invalid findings');
              attempt.success = true;
              return generated;
            } catch (error) {
              attempt.failure = error instanceof Error ? error.message : 'Semantic audit failed';
              throw error;
            } finally {
              span.end();
              attempt.elapsedMs = performance.now() - started;
              await learned?.(identity, { elapsedMs: attempt.elapsedMs, success: attempt.success });
              await semanticTelemetry.exportTrace();
              const events = (
                JSON.parse(await readFile(semanticTrace, 'utf8')) as { traceEvents: unknown[] }
              ).traceEvents;
              traceEvents.push(...events.slice(exportedEvents));
              exportedEvents = events.length;
              results.semantic = {
                capture: sample,
                attempts,
                findings,
                chunkCount: attempts.length,
                classification: 'suggestions-requiring-review',
                promptSha256,
              };
              await flush();
            }
          },
        });
        findings = analysis.findings.map(({ category, explanation, evidence }) => ({
          suggestion: { issue: category, suggestion: explanation },
          evidence,
        }));
        results.semantic = {
          capture: sample,
          attempts,
          findings,
          chunkCount: attempts.length,
          classification: 'suggestions-requiring-review',
          promptSha256,
          coverage: analysis.coverage,
          coverageComplete: false,
          coverageNote:
            'Effective prompts of agents participating in the runtime capture; inactive members and interactive Plan approval are not covered.',
        };
        completed++;
        progress({
          event: 'case.completed',
          suite: 'instruction-semantic',
          case: 'effective native Pi prompt',
          completed,
          total,
        });
      };
      if (preset === 'audit') {
        const sample = await run(
          'read-only',
          'off',
          async (capture) => {
            results.semantic = {
              capture,
              findings: [],
              classification: 'suggestions-requiring-review',
            };
            await flush();
          },
          hosted,
        );
        await auditPrompt(sample);
      }
      const tasks: Array<{
        arm: 'complete';
        scenario: Scenario;
        repetition: number;
        attempts: Array<Awaited<ReturnType<typeof run>>>;
        success: boolean;
        initialSuccess: boolean;
        elapsedMs: number;
        pending: boolean;
      }> = [];
      const refreshResults = () => {
        results.behavior = { tasks };
        results.bottlenecks = {
          source: 'behavior',
          totalElapsedMs: tasks.reduce((sum, task) => sum + task.elapsedMs, 0),
          cases: tasks.map(({ scenario, repetition, elapsedMs, pending }) => ({
            scenario,
            repetition,
            elapsedMs,
            pending,
          })),
          timings: attributeEvaluationTrace(traceEvents),
          note: 'Timings use the same executions as Behavior Evaluation. Trace categories can overlap; do not sum them as independent task time.',
        };
      };
      if (preset !== 'audit') {
        const scenarios =
          selectedScenario && selectedScenario !== 'summarization'
            ? [selectedScenario]
            : preset === 'quick'
              ? ['targeted-fix' as const]
              : SCENARIOS;
        for (let repetition = 0; repetition < repetitions; repetition++) {
          for (const scenario of scenarios) {
            progress({
              event: 'case.started',
              suite: 'behavior',
              case: `${scenario} · ${repetition + 1}/${repetitions}`,
              completed,
              total,
            });
            const task = {
              arm: 'complete' as const,
              scenario,
              repetition,
              attempts: [] as Array<Awaited<ReturnType<typeof run>>>,
              success: false,
              initialSuccess: false,
              elapsedMs: 0,
              pending: true,
            };
            tasks.push(task);
            const saveAttempt = async (partial: EvaluationAttempt) => {
              task.attempts.push(partial);
              task.elapsedMs = task.attempts.reduce((sum, value) => sum + value.elapsedMs, 0);
              task.success = partial.success;
              if (task.attempts.length === 1) task.initialSuccess = partial.success;
              refreshResults();
              await flush();
            };
            const levels = hosted ? (['off'] as const) : (['off', 'low'] as const);
            for (const thinking of levels) {
              const attempt = await run(scenario, thinking, saveAttempt, hosted);
              task.elapsedMs = task.attempts.reduce((sum, value) => sum + value.elapsedMs, 0);
              task.success = attempt.success;
              if (task.attempts.length === 1) task.initialSuccess = attempt.success;
              task.pending =
                !attempt.success &&
                thinking === 'off' &&
                !signal.aborted &&
                attempt.failureCategory !== 'runtime';
              refreshResults();
              await flush();
              signal.throwIfAborted();
              if (attempt.failureCategory === 'runtime') {
                completed++;
                progress({
                  event: 'case.failed',
                  suite: 'behavior',
                  case: scenario,
                  completed,
                  total,
                  message: attempt.failure,
                });
                await flush();
                throw new Error(
                  `${scenario} execution failed: ${attempt.failure ?? 'Runtime prerequisite failed'}`,
                );
              }
              if (attempt.success || attempt.failureCategory === 'limits') break;
            }
            if (!hosted && task.attempts.at(-1)?.failureCategory === 'limits') {
              const replacement = await prepareHosted();
              if (replacement) {
                metadata.model = `${HOSTED_EVALUATION.provider}/${HOSTED_EVALUATION.model}`;
                const attempt = await run(scenario, 'off', saveAttempt, replacement);
                task.success = attempt.success;
                task.elapsedMs = task.attempts.reduce((sum, value) => sum + value.elapsedMs, 0);
              } else {
                task.pending = true;
                metadata.limitations.push(`Safeguard fallback pending: ${hostedUnavailable}`);
                refreshResults();
                await flush();
                return {
                  result: { preset, setup, repetitions, results },
                  trace: { traceEvents },
                  metadata,
                  pending: true,
                };
              }
            }
            task.pending = false;
            completed++;
            progress({
              event: task.success ? 'case.completed' : 'case.failed',
              suite: 'behavior',
              case: scenario,
              completed,
              total,
              message: task.attempts.at(-1)?.failure,
            });
            refreshResults();
            await flush();
            if (!task.success)
              throw new Error(
                `${scenario} failed: ${task.attempts.at(-1)?.failure ?? 'Objective checks failed'}`,
              );
          }
        }
      }
      if (preset === 'full') {
        const sample = tasks[0]?.attempts.at(-1);
        if (!sample)
          throw new Error(
            'Behavior Evaluation did not capture an effective prompt for Instruction Audit',
          );
        await auditPrompt(sample);
      }
      await flush();
      return {
        result: { preset, setup, repetitions, model: metadata.model, results },
        trace: { traceEvents },
        metadata,
        pending: semanticPending,
      };
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  };
}
