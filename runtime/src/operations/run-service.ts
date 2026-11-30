import { createHash, randomUUID } from 'node:crypto';
import type { RunAction, RunLogQuery, RunRequest, RunResult } from '../tools/run.js';
import type { ToolContext } from '../tools/types.js';
import { OperationalCommandError, type OperationalCommandRunner } from './process.js';
import { RunLogCapacityError } from './run-logs.js';

export interface RunBinding {
  sessionId: string;
  passId: string;
  taskId: string;
  agentId: string;
  worktree: string;
  worktreeIncarnation: string;
}

export interface PlannedRun {
  steps: readonly (readonly string[])[];
  profile: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxOutputBytes: number;
  mutationKey?: string;
  mutationPath?: string;
  retryable?: true;
  contextFingerprint?: string;
}

type Capture = {
  stdout: string;
  stderr: string;
  exitCode?: number;
  truncated?: boolean;
  environment: NodeJS.ProcessEnv;
};
type State = 'pending' | 'running' | 'success' | 'failure' | 'partial' | 'unknown';
type Retry = { task: string; profile: string };
export interface RunRecord {
  id: string;
  binding: RunBinding;
  state: State;
  createdAt: string;
  finishedAt?: string;
  task?: string;
  background?: true;
  profile: string;
  fingerprint: string;
  contextFingerprint?: string;
  mutationPath?: string;
  retry?: Retry;
  result?: Record<string, unknown>;
}

type AuthorizedRun = {
  binding: RunBinding;
  execute: OperationalCommandRunner;
  nativeAdmission?: true;
};

interface RunServiceOptions {
  authorize(context: ToolContext, action: RunAction): Promise<AuthorizedRun> | AuthorizedRun;
  plan(binding: RunBinding, request: RunRequest, signal: AbortSignal): Promise<PlannedRun>;
  tasks(
    binding: RunBinding,
    request: RunRequest,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>>;
  records(binding: RunBinding, run?: string): Promise<readonly RunRecord[]> | readonly RunRecord[];
  save(binding: RunBinding, record: RunRecord): Promise<void> | void;
  writeLogs(run: string, output: Capture): Promise<void>;
  readLogs(run: string, query: RunLogQuery): Promise<object>;
  summarize(argv: readonly string[], output: Capture): Record<string, unknown>;
  completed?(record: RunRecord): void;
}

type LiveRun = {
  binding: RunBinding;
  controller: AbortController;
  result: Promise<RunRecord>;
};

const isLive = ({ state }: RunRecord) => state === 'pending' || state === 'running';
const failure = (code: string): RunResult => ({ status: 'blocked', code });

export function sameRunOwner(left: RunBinding, right: RunBinding): boolean {
  return (
    left.agentId === right.agentId &&
    left.sessionId === right.sessionId &&
    left.passId === right.passId &&
    left.worktree === right.worktree &&
    left.worktreeIncarnation === right.worktreeIncarnation
  );
}

function report(record: RunRecord): RunResult {
  return {
    ...record.result,
    run: record.id,
    status: record.state,
    ...(record.task && { task: record.task }),
    profile: record.profile,
    ...(record.state === 'unknown' &&
      record.result?.code !== 'RUN_RESOURCES_RECONCILED' && {
        reconciliation: {
          action: 'run.reconcile',
          resourceId: record.id,
          revision: record.fingerprint,
        },
      }),
    ...(record.finishedAt && {
      durationMs: Date.parse(record.finishedAt) - Date.parse(record.createdAt),
    }),
  };
}

async function waitFor(
  job: LiveRun,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<RunRecord | undefined> {
  const stopped = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => stopped.resolve(undefined), timeoutMs);
  const cancel = () => stopped.resolve(undefined);
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    return await Promise.race([job.result, stopped.promise]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}

export function createRunService(options: RunServiceOptions) {
  const live = new Map<string, LiveRun>();
  const mutations = new Set<string>();

  async function reconcile(binding: RunBinding, record: RunRecord) {
    if (!isLive(record) || live.has(record.id)) return record;
    const observed: RunRecord = {
      ...record,
      state: 'unknown',
      finishedAt: new Date().toISOString(),
      result: { code: 'RUN_INTERRUPTED_WITHOUT_RESULT' },
    };
    await options.save(binding, observed);
    return observed;
  }

  async function complete(
    record: RunRecord,
    plan: PlannedRun,
    execution: AuthorizedRun,
    signal: AbortSignal,
    started?: () => void,
  ): Promise<RunRecord> {
    let stdout = '';
    let stderr = '';
    let argv: readonly string[] = [];
    let exitCode: number | undefined;
    let code: string | undefined;
    let truncated = false;
    const end = Date.now() + plan.timeoutMs;
    try {
      for (const step of plan.steps) {
        signal.throwIfAborted();
        argv = step;
        const [command, ...args] = argv;
        if (!command) throw new Error('Empty planned invocation.');
        const remaining = end - Date.now();
        if (remaining <= 0) throw new OperationalCommandError('timeout');
        const result = await execution.execute({
          command,
          args,
          cwd: plan.cwd,
          env: plan.env,
          maxOutputBytes: Math.max(
            1,
            plan.maxOutputBytes - Buffer.byteLength(stdout) - Buffer.byteLength(stderr),
          ),
          timeout: remaining,
          signal,
          onStarted: started,
          capturePartial(output) {
            stdout += output.stdout;
            stderr += output.stderr;
          },
        });
        stdout += result.stdout;
        stderr += result.stderr;
        exitCode = result.code;
        truncated ||= result.truncated === true;
        if (exitCode !== 0) break;
      }
    } catch (error) {
      const observed = error instanceof OperationalCommandError ? error.code : undefined;
      code =
        observed === 'timeout'
          ? 'RUN_DEADLINE_EXCEEDED'
          : observed === 'cancelled'
            ? 'RUN_CANCELLED'
            : observed === 'output-limit'
              ? 'RUN_OUTPUT_LIMIT'
              : observed === 'spawn-failed'
                ? 'RUN_START_FAILED'
                : observed === 'permission-denied'
                  ? 'RUN_AUTHORIZATION_DENIED'
                  : 'RUN_OUTCOME_UNCONFIRMED';
    }

    const output = {
      stdout,
      stderr,
      exitCode,
      truncated: truncated || code === 'RUN_OUTPUT_LIMIT',
      environment: plan.env,
    };
    const logState = await options.writeLogs(record.id, output).then(
      () => 'saved' as const,
      (error: unknown) =>
        error instanceof RunLogCapacityError ? ('capacity' as const) : ('unavailable' as const),
    );
    const savedLogs = logState === 'saved';
    const status =
      code === 'RUN_OUTCOME_UNCONFIRMED'
        ? 'unknown'
        : code || exitCode !== 0
          ? 'failure'
          : savedLogs
            ? 'success'
            : 'partial';
    const completed: RunRecord = {
      ...record,
      state: status,
      finishedAt: new Date().toISOString(),
      result: {
        ...options.summarize(argv, output),
        ...(exitCode !== undefined && !code && { exitCode }),
        ...(code && { code }),
        ...(output.truncated && { outputTruncated: true }),
        ...(savedLogs && { logs: record.id }),
        ...(!savedLogs && {
          logsUnavailable: true,
          ...(logState === 'capacity' && { logCapacityReached: true }),
        }),
      },
    };
    await options.save(record.binding, completed);
    try {
      options.completed?.(completed);
    } catch {
      // > A session notification does not change the durable execution outcome.
    }
    return completed;
  }

  async function start(
    authorized: AuthorizedRun,
    request: RunRequest,
    context: ToolContext,
    previous?: RunRecord,
  ): Promise<RunResult> {
    const { binding } = authorized;
    const plan = await options.plan(binding, request, context.signal);
    const execution = await options.authorize(context, request.action);
    context.signal.throwIfAborted();
    if (!sameRunOwner(binding, execution.binding) || binding.taskId !== execution.binding.taskId)
      return failure('RUN_AUTHORIZATION_CHANGED');
    if (!plan.steps.length)
      return request.action === 'prepare_env'
        ? { status: 'success', profile: plan.profile, alreadyPrepared: true }
        : failure('RUN_PLAN_UNAVAILABLE');
    if (execution.nativeAdmission && request.background && plan.steps.length !== 1)
      return failure('RUN_BACKGROUND_REQUIRES_ONE_NATIVE_INVOCATION');
    if (previous && !plan.retryable) return failure('RUN_RETRY_NO_LONGER_ALLOWED');
    if (plan.mutationKey && mutations.has(plan.mutationKey)) return failure('RUN_ENVIRONMENT_BUSY');

    const id = `run-${randomUUID()}`;
    const fingerprint = createHash('sha256').update(JSON.stringify(plan.steps)).digest('hex');
    const changes = previous
      ? [
          ...(previous.fingerprint !== fingerprint ? ['command'] : []),
          ...(previous.contextFingerprint !== plan.contextFingerprint ? ['context'] : []),
        ]
      : [];
    if (previous && changes.length)
      return { status: 'blocked', code: 'RUN_RETRY_CONTEXT_CHANGED', changes };
    const record: RunRecord = {
      id,
      binding,
      state: 'running',
      createdAt: new Date().toISOString(),
      profile: plan.profile,
      ...(request.background && { background: true as const }),
      fingerprint,
      ...(request.task && { task: request.task }),
      ...(plan.contextFingerprint && { contextFingerprint: plan.contextFingerprint }),
      ...(plan.mutationPath && { mutationPath: plan.mutationPath }),
      ...(request.task &&
        plan.retryable &&
        !request.args &&
        !request.cwd &&
        !request.timeout &&
        plan.contextFingerprint && { retry: { task: request.task, profile: plan.profile } }),
    };
    const controller = new AbortController();
    const resolved = Promise.withResolvers<RunRecord>();
    const admitted = Promise.withResolvers<void>();
    const job = { binding, controller, result: resolved.promise };
    if (plan.mutationKey) mutations.add(plan.mutationKey);
    live.set(id, job);
    try {
      await options.save(binding, record);
    } catch (error) {
      live.delete(id);
      if (plan.mutationKey) mutations.delete(plan.mutationKey);
      throw error;
    }
    const admission =
      request.background && execution.nativeAdmission ? () => admitted.resolve() : undefined;
    void complete(record, plan, execution, controller.signal, admission)
      .then(resolved.resolve, () =>
        resolved.resolve({
          ...record,
          state: 'unknown',
          result: { code: 'RUN_RESULT_UNAVAILABLE' },
        }),
      )
      .finally(() => {
        live.delete(id);
        if (plan.mutationKey) mutations.delete(plan.mutationKey);
      });

    if (request.background && !execution.nativeAdmission) return report(record);
    const cancel = () => controller.abort(new OperationalCommandError('cancelled'));
    context.signal.addEventListener('abort', cancel, { once: true });
    if (context.signal.aborted) cancel();
    try {
      if (request.background) {
        const result = await Promise.race([admitted.promise.then(() => record), job.result]);
        return report(result);
      }
      if (execution.nativeAdmission) return report(await job.result);
      const result = await waitFor(job, context.signal, 25_000);
      return report(result ?? record);
    } finally {
      context.signal.removeEventListener('abort', cancel);
    }
  }

  async function invoke(request: RunRequest, context: ToolContext): Promise<RunResult> {
    const authorized = await options.authorize(context, request.action);
    const { binding } = authorized;
    context.signal.throwIfAborted();
    if (request.action === 'tasks')
      return { ...(await options.tasks(binding, request, context.signal)), status: 'success' };
    if (request.action === 'exec' || request.action === 'prepare_env')
      return start(authorized, request, context);

    const owned = (await options.records(binding, request.run)).filter((record) =>
      sameRunOwner(record.binding, binding),
    );
    if (request.action === 'list') {
      const limit = request.limit ?? 10;
      const recent = owned.slice().reverse().slice(0, limit);
      return {
        status: 'success',
        runs: await Promise.all(
          recent.map(async (record) => report(await reconcile(binding, record))),
        ),
        omitted: owned.length - recent.length,
      };
    }
    const observed = owned.find(({ id }) => id === request.run);
    if (!observed) return failure('RUN_NOT_FOUND');
    const record = await reconcile(binding, observed);
    if (request.action === 'status') return report(record);
    if (request.action === 'retry') {
      if (
        record.state !== 'failure' ||
        typeof record.result?.exitCode !== 'number' ||
        record.result.exitCode === 0 ||
        !record.retry
      )
        return failure('RUN_RETRY_NOT_ALLOWED');
      return start(authorized, { action: 'exec', ...record.retry }, context, record);
    }
    if (request.action === 'logs') {
      if (isLive(record)) return { ...report(record), code: 'RUN_LOGS_PENDING' };
      return {
        ...(await options.readLogs(record.id, request)),
        status: 'success',
        run: record.id,
      };
    }
    const job = live.get(record.id);
    if (!job) return report(record);
    if (request.action === 'cancel') job.controller.abort(new OperationalCommandError('cancelled'));
    const result = await waitFor(job, context.signal, Math.min(request.timeout ?? 15, 25) * 1000);
    return result ? report(result) : { ...report(record), code: 'RUN_WAIT_DEADLINE' };
  }

  function cancelWhere(predicate: (binding: RunBinding) => boolean): number {
    let count = 0;
    for (const job of live.values()) {
      if (!predicate(job.binding)) continue;
      job.controller.abort(new OperationalCommandError('cancelled'));
      count++;
    }
    return count;
  }

  return { invoke, cancelWhere };
}
