import type { ModeRegistry } from '../integrations/mode-loader.js';
import { stockModes } from '../mode-api/index.js';
import type { RuntimeCommand, RuntimeEvent, Session, SessionMode } from '../workflow-api/index.js';
import type { CoordinationStore } from '../storage/coordination.js';
import type { CommandContext, CommandRoutes } from './command-dispatch.js';
import type { GoalRecord, GoalWorkflow } from './goal.js';
import type { PlanningWorkflow } from './planning.js';
import { readSessionMode } from './workflow-mode.js';
import { CommandRejectedError, recordStoredCommand } from './command-outcome.js';

type WorkflowCommandKind = Extract<
  RuntimeCommand['type'],
  | `mode.${string}`
  | `goal.${string}`
  | `planning.${string}`
  | `decision.${string}`
  | `guidance.${string}`
>;

interface WorkflowCommandsDependencies {
  store: CoordinationStore;
  modes: ModeRegistry;
  goals: GoalWorkflow;
  planning: PlanningWorkflow;
  initializeSession(session: Session): Promise<void>;
  initialized(session: Session): boolean;
  selectSessionMode(
    session: Session,
    mode: SessionMode,
    revision: number,
    verify?: () => void,
  ): Promise<unknown>;
  modeLeaderIsIdle(session: Session): Promise<boolean>;
  controlGoal(
    session: Session,
    command: Extract<RuntimeCommand, { type: 'goal.control' }>,
    recordCommit: CommandContext['recordCommit'],
  ): Promise<unknown>;
  goalDraftAllowed(
    session: Session,
    nativeAgentId: string,
    document: string,
    mode: 'read',
  ): boolean;
  emit(event: RuntimeEvent): void;
}

export function createWorkflowCommands(
  deps: WorkflowCommandsDependencies,
): CommandRoutes<WorkflowCommandKind> {
  const { store, goals, planning } = deps;

  function runPlanning(context: CommandContext, command: RuntimeCommand) {
    return planning.execute(context.session, context.actor, command, context.recordCommit);
  }

  function runGoalTransition(context: CommandContext, transition: () => Promise<unknown>) {
    if (context.actor.kind !== 'user')
      throw new CommandRejectedError(
        'forbidden',
        'Goal transitions require authenticated user authority',
      );
    return transition().finally(() =>
      deps.emit({ type: 'workflow.goal.changed', sessionId: context.session.id }),
    );
  }

  return {
    'guidance.loaded': {
      effects: [],
      async run(context, command) {
        const { session, actor, identity } = context;
        const result = await runPlanning(context, command);
        if (actor.kind !== 'agent' || !identity) return result;
        if (command.waitUntilReady) {
          if (command.inspection.diagnostics.length > 0)
            throw new Error('Native guidance failed; Session initialization is unavailable');
          // > Only a real turn waits. session_start must return before provider creation can finish.
          let timeout: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              deps.initializeSession(session),
              new Promise<never>((_resolve, reject) => {
                timeout = setTimeout(
                  () =>
                    reject(new Error('Session initialization timed out; retry the conversation')),
                  20_000,
                );
              }),
            ]);
          } finally {
            clearTimeout(timeout);
          }
        } else if (!deps.initialized(session) && command.inspection.diagnostics.length === 0) {
          setTimeout(() => {
            void deps
              .initializeSession(session)
              .catch(() =>
                deps.emit({ type: 'session.initialization.failed', sessionId: session.id }),
              );
          }, 0);
        }
        return result;
      },
    },
    'guidance.inspect': { run: runPlanning, effects: [] },
    'mode.show': {
      effects: [],
      run: ({ session }) => ({
        ...readSessionMode(store, session.id),
        catalog: deps.modes.catalog(),
      }),
    },
    'mode.set': {
      async run({ session, actor, recordCommit }, command) {
        if (actor.kind !== 'user')
          throw new CommandRejectedError(
            'forbidden',
            'Mode transitions require authenticated user authority',
          );
        const result = await deps.selectSessionMode(
          session,
          command.mode,
          command.expectedRevision,
        );
        recordCommit({ command: command.type, recordId: session.id });
        return result;
      },
    },
    'goal.show': {
      effects: [],
      run({ session, actor }, command) {
        const goal = goals.project(session.id, command.goalId);
        if (
          goal?.status === 'preparing' &&
          (actor.kind === 'user' ||
            deps.goalDraftAllowed(session, actor.nativeAgentId, goal.document.path, 'read'))
        )
          return {
            ...goal,
            working: { reference: goal.document, ...goals.read(session.id, goal.id) },
          };
        return goal;
      },
    },
    'goal.register': {
      run(context, command) {
        return runGoalTransition(context, async () => {
          const { session } = context;
          if (command.planId) planning.get(session.id, command.planId);
          const current = readSessionMode(store, session.id);
          let registered: GoalRecord | undefined;
          await deps.selectSessionMode(session, stockModes.goal, current.revision, () => {
            registered = recordStoredCommand(
              context.recordCommit,
              command.type,
              goals.register(session.id, command),
            );
          });
          return registered;
        });
      },
    },
    'goal.start': {
      run(context, command) {
        return runGoalTransition(context, async () => {
          const { session } = context;
          const plan = planning.get(session.id, command.planId);
          const goal = goals.get(session.id, command.goalId);
          const presented = planning.presented(session.id, plan.id);
          if (
            plan.stage !== 'approved' ||
            plan.revision !== command.revision ||
            plan.presentationId !== command.presentationId
          )
            throw new Error('Start Goal with the exact approved Plan presentation');
          if (
            !presented?.goal &&
            (goal.strategy.kind !== 'sequential' || goal.requiredEvidence.length)
          )
            throw new Error(
              'A changed pursuit strategy or evidence requirement needs a new Plan approval',
            );
          const current = readSessionMode(store, session.id);
          let active: GoalRecord | undefined;
          await deps.selectSessionMode(session, stockModes.goal, current.revision, () => {
            const next = goals.prepareStart(session.id, { ...command, plan }, presented?.goal);
            active = recordStoredCommand(
              context.recordCommit,
              command.type,
              goals.commitStart(next),
            );
          });
          return active;
        });
      },
    },
    'goal.control': {
      effects: ['schedule', 'publication'],
      run({ session, actor, recordCommit }, command) {
        if (actor.kind !== 'user')
          throw new CommandRejectedError(
            'forbidden',
            'Goal transitions require authenticated user authority',
          );
        try {
          return deps.controlGoal(session, command, recordCommit);
        } finally {
          deps.emit({ type: 'workflow.goal.changed', sessionId: session.id });
        }
      },
    },
    'planning.start': { run: runPlanning, effects: ['schedule', 'planning', 'publication'] },
    'planning.design.start': { run: runPlanning, effects: ['schedule', 'planning'] },
    'planning.continue': { run: runPlanning, effects: ['schedule', 'planning', 'publication'] },
    'planning.submit': { run: runPlanning, effects: ['schedule', 'planning', 'publication'] },
    'planning.show': { run: runPlanning, effects: [] },
    'planning.questions': { run: runPlanning, effects: [] },
    'planning.approve': {
      effects: ['planning', 'publication', 'worktree'],
      async run(context, command) {
        const { session, actor } = context;
        if (
          command.goal &&
          actor.kind === 'user' &&
          readSessionMode(store, session.id).mode !== stockModes.goal &&
          planning.get(session.id, command.planId).stage !== 'approved' &&
          !(await deps.modeLeaderIsIdle(session))
        )
          throw new CommandRejectedError(
            'state-conflict',
            'Wait for the native Leader to reach an idle boundary before starting Goal',
          );
        return runPlanning(context, command);
      },
    },
    'planning.reject': { run: runPlanning, effects: ['schedule', 'planning', 'publication'] },
    'planning.abandon': { run: runPlanning, effects: ['schedule', 'planning', 'publication'] },
    'decision.create': { run: runPlanning, effects: ['schedule', 'planning'] },
    'decision.answer': { run: runPlanning, effects: ['schedule', 'planning'] },
  };
}
