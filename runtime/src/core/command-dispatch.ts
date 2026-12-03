import type {
  NativeBinding,
  RuntimeActor,
  RuntimeCommand,
  Session,
} from '../workflow-api/index.js';
import {
  CommandRejectedError,
  CommittedCommandError,
  type CommandReceipt,
} from './command-outcome.js';

type CommandByType = {
  [Command in RuntimeCommand as Command['type']]: Command;
};
export type CommandType = keyof CommandByType;

export type CommandCaller = {
  session: Session;
  actor: RuntimeActor;
  identity: NativeBinding | undefined;
  leader: boolean;
};
export type CommandContext = CommandCaller & {
  recordCommit(receipt: CommandReceipt): void;
};
export type CommandEffect =
  | 'schedule'
  | 'checkout-heads'
  | 'planning'
  | 'publication'
  | 'worktree'
  | 'subagents'
  | 'reporting-subagent';

export type CommandRoutes<Kind extends CommandType> = {
  [Type in Kind]: {
    run(context: CommandContext, command: CommandByType[Type]): unknown;
    effects?: readonly CommandEffect[];
  };
};

export function requireLeader(actor: RuntimeActor, leader: boolean): void {
  if (actor.kind === 'agent' && !leader)
    throw new CommandRejectedError('forbidden', 'Only the bound leader may schedule team work');
}

export class CommandDispatcher {
  constructor(
    private readonly commands: CommandRoutes<CommandType>,
    private readonly applyEffect: (
      effect: CommandEffect,
      caller: CommandCaller,
    ) => void | Promise<void>,
  ) {}

  async execute<Type extends CommandType>(
    caller: CommandCaller,
    command: CommandByType[Type] & { type: Type },
  ): Promise<unknown> {
    const route = this.commands[command.type];
    let receipt: CommandReceipt | undefined;
    try {
      const result = await route.run(
        {
          ...caller,
          recordCommit: (committed) => {
            receipt = committed;
          },
        },
        command,
      );
      for (const effect of route.effects ?? ['schedule']) {
        const pending = this.applyEffect(effect, caller);
        if (pending) await pending;
      }
      return result;
    } catch (error) {
      if (receipt && !(error instanceof CommittedCommandError))
        throw new CommittedCommandError(receipt, error);
      throw error;
    }
  }
}
