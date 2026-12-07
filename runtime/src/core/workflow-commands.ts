import type { ModePackage, ModeRegistry } from '../integrations/mode-loader.js';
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
  modePackage(session: Session, mode: SessionMode): ModePackage | undefined;
  preparationMode(sessionId: string, selected: SessionMode): SessionMode | undefined;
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
  reconcileGoal(session: Session): Promise<void>;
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
  type LifecycleCommand = Extract<RuntimeCommand, { type: 'mode.action' }>;
  const pendingActions = new Map<string, Promise<unknown>>();

  function modeActions(session: Session, mode: SessionMode) {
    const preparation = deps.preparationMode(session.id, mode);
    const actions = [
      ...(deps.modePackage(session, mode)?.manifest.actions ?? []),
      ...(preparation ? (deps.modePackage(session, preparation)?.manifest.actions ?? []) : []),
    ];
    const goal = goals.active(session.id);
    if (
      mode !== stockModes.goal &&
      goal?.approvedLink &&
      (goal.status === 'paused' || goal.status === 'blocked') &&
      deps.modePackage(session, stockModes.goal)?.manifest.actions.includes('resume-goal')
    )
      actions.push('resume-goal');
    return [...new Set(actions)];
  }

  async function runPlanning(context: CommandContext, command: RuntimeCommand) {
    const { session, actor, recordCommit } = context;
    if (command.type !== 'planning.submit')
      return planning.execute(session, actor, command, recordCommit);
    const previous = planning.get(session.id, command.planId).presentationId;
    const result = await planning.execute(session, actor, command, recordCommit);
    const current = planning.get(session.id, command.planId);
    if (current.stage === 'awaiting-approval' && current.presentationId !== previous)
      deps.emit({
        type: 'plan.presented',
        sessionId: session.id,
        planId: current.id,
        revision: current.revision,
      });
    return result;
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

  async function runModeAction(context: CommandContext, command: LifecycleCommand) {
    const { session, recordCommit } = context;
    const selected = readSessionMode(store, session.id);
    if (selected.revision !== command.expectedRevision)
      throw new CommandRejectedError(
        'state-conflict',
        'Refresh the Session before retrying the Mode action',
      );
    const { action } = command;
    if (!modeActions(session, selected.mode).includes(action.name))
      throw new CommandRejectedError(
        'state-conflict',
        'The selected Mode does not offer this action',
      );
    const activeGoal = goals.active(session.id);
    if ('planId' in action) {
      if (selected.mode === stockModes.goal && activeGoal?.planId !== action.planId)
        throw new CommandRejectedError('state-conflict', 'Use the preparation linked to this Goal');
      if (action.name === 'continue-to-plan')
        return runPlanning(context, { type: 'planning.continue', planId: action.planId });
      if (action.name === 'present-plan') {
        const plan = planning.get(session.id, action.planId);
        const presentation = planning.presented(session.id, plan.id);
        if (plan.stage !== 'awaiting-approval' || presentation?.id !== action.presentationId)
          throw new CommandRejectedError(
            'state-conflict',
            'The Plan presentation changed. Refresh the workflow before opening it.',
          );
        return presentation;
      }
      const { presentation, created } = planning.finishDesign(session.id, action.planId);
      recordCommit({ command: command.type, recordId: presentation.id });
      if (created)
        deps.emit({
          type: 'design.finished',
          sessionId: session.id,
          planId: action.planId,
          revision: presentation.revision,
        });
      return { id: presentation.id, planId: presentation.planId, revision: presentation.revision };
    }
    if (activeGoal?.id !== action.goalId)
      throw new CommandRejectedError('state-conflict', 'Use the active Goal in this Session');
    if (action.name === 'complete-goal') {
      if (activeGoal.version !== action.expectedVersion)
        throw new CommandRejectedError(
          'state-conflict',
          'Goal changed. Refresh the Session before retrying.',
        );
      await deps.reconcileGoal(session);
      return goals.project(session.id, action.goalId);
    }
    return runGoalTransition(context, () =>
      deps.controlGoal(
        session,
        {
          type: 'goal.control',
          action: action.name === 'pause-goal' ? 'pause' : 'resume',
          goalId: action.goalId,
          expectedVersion: action.expectedVersion,
        },
        recordCommit,
      ),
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
      run: ({ session }) => {
        const selected = readSessionMode(store, session.id);
        return {
          ...selected,
          catalog: deps.modes.catalog(),
          actions: modeActions(session, selected.mode),
        };
      },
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
    'mode.action': {
      effects: ['planning', 'schedule', 'publication'],
      async run(context, command) {
        const { session, actor, recordCommit } = context;
        if (actor.kind !== 'user')
          throw new CommandRejectedError(
            'forbidden',
            'Mode actions require authenticated user authority',
          );
        const { action } = command;
        if (action.name === 'finish-design' || action.name === 'present-plan')
          return runModeAction(context, command);
        const id = JSON.stringify([
          command.expectedRevision,
          action.name,
          'planId' in action ? action.planId : [action.goalId, action.expectedVersion],
        ]);
        const stored = store.record<{ result: unknown }>(session.id, 'mode-action', id);
        if (stored) {
          recordCommit({ command: command.type, recordId: id });
          return stored.result;
        }
        const key = JSON.stringify([session.id, id]);
        const pending = pendingActions.get(key);
        if (pending) return pending;
        const result = runModeAction(context, command).then((result) => {
          if (
            action.name !== 'complete-goal' ||
            goals.get(session.id, action.goalId).status === 'completed'
          )
            store.putRecord(session.id, 'mode-action', { id, result });
          return result;
        });
        pendingActions.set(key, result);
        try {
          return await result;
        } finally {
          pendingActions.delete(key);
        }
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
        const before = readSessionMode(store, session.id);
        if (
          command.goal &&
          actor.kind === 'user' &&
          before.mode !== stockModes.goal &&
          planning.get(session.id, command.planId).stage !== 'approved' &&
          !(await deps.modeLeaderIsIdle(session))
        )
          throw new CommandRejectedError(
            'state-conflict',
            'Wait for the native Leader to reach an idle boundary before starting Goal',
          );
        try {
          return await runPlanning(context, command);
        } finally {
          if (readSessionMode(store, session.id).revision !== before.revision)
            deps.emit({ type: 'workflow.mode.changed', sessionId: session.id });
        }
      },
    },
    'planning.reject': { run: runPlanning, effects: ['schedule', 'planning', 'publication'] },
    'planning.abandon': { run: runPlanning, effects: ['schedule', 'planning', 'publication'] },
    'decision.create': { run: runPlanning, effects: ['schedule', 'planning'] },
    'decision.answer': { run: runPlanning, effects: ['schedule', 'planning'] },
  };
}
