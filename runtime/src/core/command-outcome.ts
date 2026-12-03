export type CommandReceipt =
  | { command: 'planning.approve'; planId: string; revision: string }
  | { command: 'report.create'; reportId: string; assignmentId: string }
  | { command: 'assignment.create'; assignmentId: string }
  | { command: 'task.update'; taskId: string }
  | { command: 'review.create'; reviewId: string }
  | { command: 'pass.worktree.release'; passId: string };

export class CommittedCommandError extends Error {
  readonly kind = 'committed-follow-up-failed';

  constructor(
    readonly receipt: CommandReceipt,
    cause: unknown,
  ) {
    super('The command was saved, but follow-up work failed. Refresh its current state.', {
      cause,
    });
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
