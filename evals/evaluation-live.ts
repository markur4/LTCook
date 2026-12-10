/** Explicit source-checkout live validation; ordinary CI never invokes this entry. */
import path from 'node:path';
import {
  EvalPresetSchema,
  EvalSetupSchema,
  EvalScenarioSchema,
  SummarizationGraderSchema,
  type EvalScenario,
  type SummarizationGrader,
} from '../runtime/src/evals/contracts.js';
import { prepareOllamaModel } from '../runtime/src/integrations/ollama-models.js';
import { createEvalEngine } from '../runtime/src/evals/engine.js';
import { EvalRunService } from '../runtime/src/evals/service.js';
import { resolveEvaluationContext } from '../runtime/src/evals/setup.js';

const [setupInput, presetInput, stateInput, ...argumentsInput] = process.argv.slice(2);
let workspaceRoot: string | undefined;
let scenario: EvalScenario | undefined;
let summarizationGrader: SummarizationGrader | undefined;
let repetitions = 1;
for (let index = 0; index < argumentsInput.length; index++) {
  const argument = argumentsInput[index]!;
  if (argument === '--case') {
    scenario = EvalScenarioSchema.parse(argumentsInput[++index]);
  } else if (argument === '--summarization-grader') {
    summarizationGrader = SummarizationGraderSchema.parse(argumentsInput[++index]);
  } else if (argument === '--repetitions') {
    repetitions = Number(argumentsInput[++index]);
    if (!Number.isSafeInteger(repetitions) || repetitions < 1)
      throw new Error('Repetitions must be a positive integer');
  } else if (!workspaceRoot && !argument.startsWith('--')) workspaceRoot = argument;
  else throw new Error(`Unknown evaluation argument: ${argument}`);
}
if (!setupInput || !presetInput || !stateInput)
  throw new Error(
    'Usage: bun evals/evaluation-live.ts current|synthetic quick|audit|behavior|bottlenecks|full PRIVATE_STATE_DIRECTORY [REGISTERED_WORKSPACE] [--case read-only|no-op|targeted-fix|summarization] [--repetitions N] [--summarization-grader claude-haiku-5-5]',
  );
const setup = EvalSetupSchema.parse(setupInput);
const preset = EvalPresetSchema.parse(presetInput);
const root = path.resolve(import.meta.dir, '..');
const state = path.resolve(stateInput);
const python = path.join(root, '.venv/bin/python');
const teamSelection = process.env.LTCOOK_TEAM ?? 'default-minimal';
const context = resolveEvaluationContext({ python, setup: 'current', teamSelection });
process.env.LTCOOK_PYTHON ??= python;

const service = new EvalRunService(
  state,
  createEvalEngine({
    resources: path.join(root, 'runtime/resources'),
    appRoot: root,
    python,
    teamSelection,
    summarization: context.summarization,
    endpoint: context.summarization?.endpoint,
    localInferenceEnabled: context.localInferenceEnabled === true,
    prepareModel: prepareOllamaModel,
  }),
);
await service.initialize();
const cancel = () => {
  void service.close();
};
process.once('SIGINT', cancel);
process.once('SIGTERM', cancel);
try {
  const id = await service.start({
    setup,
    preset,
    repetitions,
    ...(scenario ? { scenario } : {}),
    ...(summarizationGrader ? { summarizationGrader } : {}),
    ...(workspaceRoot ? { workspaceRoot } : {}),
  });
  let current;
  do {
    current = await service.status(id);
    if (current.summary.status === 'running')
      await new Promise((resolve) => setTimeout(resolve, 500));
  } while (current.summary.status === 'running');
  console.log(JSON.stringify(service.report(id)));
  if (
    current.summary.status !== 'completed' ||
    ['failed', 'blocked'].includes(current.summary.summarizationQualification ?? '')
  )
    process.exitCode = 1;
} finally {
  await service.close();
  process.off('SIGINT', cancel);
  process.off('SIGTERM', cancel);
}
