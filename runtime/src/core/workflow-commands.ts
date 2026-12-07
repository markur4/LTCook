import type { ModePackage, ModeRegistry } from '../integrations/mode-loader.js';
import { canonicalModeId, noMode, stockModes } from '../mode-api/index.js';
import type {
  RuntimeCommand,
  RuntimeEvent,
  Session,
  SessionMode,
  SessionModeState,
} from '../workflow-api/index.js';
import type { CoordinationStore } from '../storage/coordination.js';
import type { CommandContext, CommandRoutes } from './command-dispatch.js';
import type { GoalRecord, GoalWorkflow } from './goal.js';
import type { PlanningWorkflow } from './planning.js';
import {
  focusPreparation,
  modeSelections,
  readSessionMode,
  selectedPreparation,
} from './workflow-mode.js';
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
  modeActionNames(session: Session, selected: SessionMode): readonly string[];
  goals: GoalWorkflow;
  planning: PlanningWorkflow;
  initializeSession(session: Session): Promise<void>;
  initialized(session: Session): boolean;
  selectSessionMode(
    session: Session,
    mode: SessionMode,
    revision: number,
    verify?: () => void,
    commit?: () => void,
    forceRevision?: boolean,
  ): Promise<SessionModeState>;
  requireModeIdle(session: Session): Promise<void>;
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
  type SelectMode = Extract<RuntimeCommand, { type: 'mode.select' }>;
  type ModeSelectionReceipt = {
    selection: SessionModeState;
    planId?: string;
    advance?: boolean;
  };
  const pendingActions = new Map<string, Promise<unknown>>();
  const pendingSelections = new Map<string, { id: string; result: Promise<unknown> }>();

  function selections(session: Session) {
    return modeSelections(
      deps.modes,
      (mode) => deps.modePackage(session, mode) !== undefined,
      planning.list(session.id),
      readSessionMode(store, session.id).mode === stockModes.goal
        ? goals.active(session.id)
        : undefined,
    );
  }

  async function selectMode(context: CommandContext, command: SelectMode, id: string) {
    const { session, actor, recordCommit } = context;
    const sessionId = session.id;
    const receipt = store.record<ModeSelectionReceipt>(sessionId, 'mode-selection', id);
    if (receipt) {
      recordCommit({ command: command.type, recordId: id });
      if (receipt.advance && receipt.planId)
        await planning.resumeContinuation(session, receipt.planId);
      return receipt.selection;
    }

    const mode = canonicalModeId(command.mode);
    function checkSelected() {
      const current = readSessionMode(store, sessionId);
      if (current.revision !== command.expectedRevision)
        throw new CommandRejectedError(
          'state-conflict',
          'Session Mode changed. Refresh the Session before retrying.',
        );
      return current;
    }
    const current = checkSelected();
    const option = selections(session).find(({ id }) => id === mode);
    if (!option?.available)
      throw new CommandRejectedError(
        'invalid-request',
        `Mode is unavailable in this Session: ${mode}`,
      );

    const goal = goals.active(sessionId);
    if (
      current.mode === stockModes.goal &&
      goal?.approvedLink &&
      mode !== stockModes.goal &&
      ['pursuing', 'blocked', 'pausing'].includes(goal.status)
    ) {
      if (command.planId)
        throw new CommandRejectedError('state-conflict', 'Pause the Goal before choosing a draft');
      const requested = await deps.selectSessionMode(
        session,
        mode,
        current.revision,
        undefined,
        () => store.putRecord(sessionId, 'mode-selection', { id, selection: current }),
      );
      recordCommit({ command: command.type, recordId: id });
      return requested;
    }

    function choose() {
      const options = selections(session).find(({ id }) => id === mode)?.preparation ?? [];
      if (command.planId) {
        const choice = options.find(({ id }) => id === command.planId);
        if (!choice)
          throw new CommandRejectedError(
            'state-conflict',
            'Choose a current preparation in this Session',
          );
        return choice;
      }
      if (options.length > 1)
        throw new CommandRejectedError(
          'state-conflict',
          'Choose which registered preparation to open',
        );
      return options[0];
    }
    const choice = choose();
    const preparingGoal =
      current.mode === stockModes.goal && goal?.status === 'preparing' && option.preparation
        ? goal
        : undefined;
    const verify = () => {
      // The Mode write itself checks the revision before this callback.
      if (choose()?.id !== choice?.id)
        throw new CommandRejectedError('state-conflict', 'The available preparations changed');
      const active = goals.active(sessionId);
      if (active?.id !== goal?.id || active?.version !== goal?.version)
        throw new CommandRejectedError('state-conflict', 'The active Goal changed');
    };
    const commit = (planId?: string, advance?: boolean) => {
      const selection = readSessionMode(store, sessionId);
      if (preparingGoal && planId && !goals.get(sessionId, preparingGoal.id).planId)
        goals.link(sessionId, preparingGoal.id, preparingGoal.version, planId);
      focusPreparation(store, sessionId, mode, planId);
      store.putRecord(sessionId, 'mode-selection', {
        id,
        selection,
        planId,
        advance,
      });
    };
    if (option.preparation && (!choice || (mode === stockModes.plan && choice.continuesDesign))) {
      const followUp = mode === stockModes.plan;
      await planning.execute(
        session,
        actor,
        choice
          ? { type: 'planning.continue', planId: choice.id }
          : {
              type: followUp ? 'planning.start' : 'planning.design.start',
              title: followUp ? 'Plan' : 'Design',
              ...(preparingGoal && !preparingGoal.planId && { goalId: preparingGoal.id }),
            },
        () => recordCommit({ command: command.type, recordId: id }),
        undefined,
        { verify, commit: (planId) => commit(planId, followUp) },
      );
    } else {
      const focus = selectedPreparation(store, sessionId);
      const visibleMode =
        focus?.modeRevision === current.revision ? focus.documentMode : current.mode;
      await deps.selectSessionMode(
        session,
        preparingGoal && choice ? stockModes.goal : mode,
        current.revision,
        verify,
        () => commit(choice?.id),
        Boolean((choice && choice.id !== focus?.planId) || visibleMode !== mode),
      );
    }
    const committed = store.record<ModeSelectionReceipt>(sessionId, 'mode-selection', id);
    if (committed) recordCommit({ command: command.type, recordId: id });
    return committed?.selection ?? readSessionMode(store, sessionId);
  }

  function runPlanning(context: CommandContext, command: RuntimeCommand) {
    const { session, actor, recordCommit } = context;
    return planning.execute(session, actor, command, recordCommit);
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

  async function runModeAction(
    context: CommandContext,
    command: LifecycleCommand,
    continuationId?: string,
  ) {
    const { session, actor, recordCommit } = context;
    const selected = readSessionMode(store, session.id);
    if (selected.revision !== command.expectedRevision)
      throw new CommandRejectedError(
        'state-conflict',
        'Refresh the Session before retrying the Mode action',
      );
    const { action } = command;
    if (!deps.modeActionNames(session, selected.mode).includes(action.name))
      throw new CommandRejectedError(
        'state-conflict',
        'The selected Mode does not offer this action',
      );
    const activeGoal = goals.active(session.id);
    if ('planId' in action) {
      if (selected.mode === stockModes.goal && activeGoal?.planId !== action.planId)
        throw new CommandRejectedError('state-conflict', 'Use the preparation linked to this Goal');
      if (action.name === 'continue-to-plan') {
        const plan = planning.get(session.id, action.planId);
        if (plan.stage !== 'preparing' || !plan.preparationOnly)
          throw new CommandRejectedError('state-conflict', 'Continue from an active Design draft');
        return planning.execute(
          session,
          actor,
          { type: 'planning.continue', planId: action.planId },
          recordCommit,
          continuationId,
        );
      }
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
      const presentation = planning.finishDesign(session.id, action.planId, action.expectedDigest);
      recordCommit({ command: command.type, recordId: presentation.id });
      deps.emit({
        type: 'design.finished',
        sessionId: session.id,
        planId: action.planId,
        presentationId: presentation.id,
        revision: presentation.revision,
      });
      return presentation;
    }
    if (action.name === 'complete-goal') {
      const goal = goals.latest(session.id);
      if (goal?.id !== action.goalId || goal.version !== action.expectedVersion)
        throw new CommandRejectedError(
          'state-conflict',
          'Goal changed. Refresh the Session before retrying.',
        );
      await deps.reconcileGoal(session);
      return goals.project(session.id, action.goalId);
    }
    if (activeGoal?.id !== action.goalId)
      throw new CommandRejectedError('state-conflict', 'Use the active Goal in this Session');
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
          selections: selections(session),
          actions: deps.modeActionNames(session, selected.mode),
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
    'mode.select': {
      effects: ['planning', 'schedule'],
      async run(context, command) {
        if (context.actor.kind !== 'user')
          throw new CommandRejectedError(
            'forbidden',
            'Mode transitions require authenticated user authority',
          );
        const { id: sessionId } = context.session;
        const id = JSON.stringify([
          command.expectedRevision,
          canonicalModeId(command.mode),
          command.planId,
        ]);
        const pending = pendingSelections.get(sessionId);
        if (pending?.id === id) return pending.result;
        if (pending)
          throw new CommandRejectedError('state-conflict', 'Wait for the current Mode selection');
        const result = selectMode(context, command, id);
        pendingSelections.set(sessionId, { id, result });
        try {
          return await result;
        } finally {
          pendingSelections.delete(sessionId);
        }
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
        if (action.name === 'present-plan') return runModeAction(context, command);
        if (action.name === 'finish-design') {
          const prior = planning.finishedDesign(session.id, action.planId, action.expectedDigest);
          return prior ?? runModeAction(context, command);
        }
        const id = JSON.stringify([
          command.expectedRevision,
          action.name,
          'planId' in action ? action.planId : [action.goalId, action.expectedVersion],
        ]);
        const key = JSON.stringify([session.id, id]);
        const pending = pendingActions.get(key);
        if (pending) return pending;
        const stored = store.record<{ result: unknown } | { planId: string }>(
          session.id,
          'mode-action',
          id,
        );
        if (stored) recordCommit({ command: command.type, recordId: id });
        if (stored && 'result' in stored) return stored.result;
        const transition = stored
          ? planning.resumeContinuation(session, stored.planId)
          : runModeAction(context, command, id);
        const result = transition.then((result) => {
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
        const target = command.goal ? stockModes.goal : noMode;
        if (actor.kind === 'user' && before.mode !== target) {
          if (planning.get(session.id, command.planId).stage === 'awaiting-approval') {
            await deps.requireModeIdle(session);
            if (readSessionMode(store, session.id).revision !== before.revision)
              throw new CommandRejectedError(
                'state-conflict',
                'Session Mode changed. Refresh the Session before retrying approval.',
              );
            const goal = goals.active(session.id);
            if (
              before.mode === stockModes.goal &&
              target === noMode &&
              goal?.approvedLink &&
              ['pursuing', 'blocked', 'pausing'].includes(goal.status)
            )
              throw new CommandRejectedError(
                'state-conflict',
                'Pause the active Goal before approving a standalone Plan',
              );
          }
        }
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
