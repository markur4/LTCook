import { redactDiagnosticText } from '../diagnostics/telemetry.js';

type StoredCommand =
  | 'approval.create'
  | 'decision.answer'
  | 'decision.create'
  | 'goal.control'
  | 'goal.register'
  | 'goal.start'
  | 'mode.set'
  | 'mode.select'
  | 'workflow.chat'
  | 'mode.action'
  | 'pass.abandon'
  | 'pass.create'
  | 'pass.update'
  | 'planning.abandon'
  | 'planning.continue'
  | 'planning.design.start'
  | 'planning.reject'
  | 'planning.start'
  | 'planning.submit'
  | 'question.ask'
  | 'question.answer'
  | 'scope.propose'
  | 'step.create'
  | 'step.update'
  | 'task.create'
  | 'task.retry'
  | 'team.close'
  | 'team.handoff'
  | 'team.release'
  | 'team.spawn';

export type CommandReceipt =
  | { command: 'planning.approve'; planId: string; revision: string }
  | { command: 'report.create'; reportId: string; assignmentId: string }
  | { command: 'assignment.create'; assignmentId: string }
  | { command: 'task.update'; taskId: string }
  | { command: 'review.create'; reviewId: string }
  | { command: 'pass.worktree.release'; passId: string }
  | { command: StoredCommand; recordId: string };

export function recordStoredCommand<Result extends { id: string }>(
  recordCommit: ((receipt: CommandReceipt) => void) | undefined,
  command: StoredCommand,
  result: Result,
): Result {
  recordCommit?.({ command, recordId: result.id });
  return result;
}

export class CommittedCommandError extends Error {
  readonly kind = 'committed-follow-up-failed';

  constructor(
    readonly receipt: CommandReceipt,
    cause: unknown,
  ) {
    const detail = cause instanceof Error ? redactDiagnosticText(cause.message).trim() : '';
    super(
      detail
        ? `The command was saved, but follow-up work failed. ${detail.slice(0, 1000)}`
        : 'The command was saved, but follow-up work failed. Refresh its current state.',
      { cause },
    );
    this.name = 'CommittedCommandError';
  }
}

/** Preserve evidence of a durable write if a subsequent effect fails. */
export async function runCommittedFollowUp(
  receipt: CommandReceipt,
  followUp: () => void | Promise<void>,
): Promise<void> {
  try {
    await followUp();
  } catch (error) {
    throw new CommittedCommandError(receipt, error);
  }
}

/** A native operation may have taken effect even though its acknowledgement failed. */
export class UncertainCommandError extends Error {
  readonly kind = 'external-outcome-uncertain';

  constructor(
    readonly command: 'team.message' | 'team.close',
    message: string,
    cause?: unknown,
  ) {
    super(message, { cause });
    this.name = 'UncertainCommandError';
  }
}

export class CommandRejectedError extends Error {
  constructor(
    readonly kind: 'invalid-request' | 'forbidden' | 'state-conflict' | 'unavailable',
    message: string,
  ) {
    super(message);
  }
}

export function commandFailureResult(error: unknown) {
  if (
    error instanceof CommittedCommandError ||
    error instanceof UncertainCommandError ||
    error instanceof CommandRejectedError
  ) {
    return {
      code: error.kind,
      error: redactDiagnosticText(error.message).slice(0, 1200),
      ...(error instanceof CommittedCommandError && { receipt: error.receipt }),
      ...(error instanceof UncertainCommandError && { command: error.command }),
    } as const;
  }
}
