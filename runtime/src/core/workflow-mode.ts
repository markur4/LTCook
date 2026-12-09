import type { ModeGuidanceSource } from '../guidance-api/index.js';
import type { ModeRegistry } from '../integrations/mode-loader.js';
import { canonicalModeId, noMode, stockModes, type ModeHarness } from '../mode-api/index.js';
import type { CoordinationStore } from '../storage/coordination.js';
import type {
  ModeSelectionOption,
  NativeAccess,
  PlanningRecord,
  SessionMode,
  SessionModeState,
} from '../workflow-api/index.js';
import type { GoalRecord } from './goal.js';

const recordKind = 'session-mode';
const recordId = 'mode';
type ModeStore = Pick<CoordinationStore, 'record' | 'putRecord' | 'commitSessionMode'>;

export function readSessionMode(store: ModeStore, sessionId: string): SessionModeState {
  const state = store.record<SessionModeState>(sessionId, recordKind, recordId);
  return state
    ? { mode: canonicalModeId(state.mode), revision: state.revision }
    : { mode: noMode, revision: 0 };
}

export function changeSessionMode(
  store: ModeStore,
  sessionId: string,
  mode: SessionMode,
  expectedRevision: number,
  commitPreparation?: () => void,
  forceRevision = false,
): SessionModeState {
  const current = readSessionMode(store, sessionId);
  if (current.revision !== expectedRevision)
    throw new Error('Session Mode changed. Refresh the Session before retrying.');
  const id = canonicalModeId(mode);
  const next =
    id === current.mode && !forceRevision ? current : { mode: id, revision: current.revision + 1 };
  if (commitPreparation || next !== current)
    store.commitSessionMode(sessionId, next, commitPreparation);
  return next;
}

export function modeSelections(
  modes: ModeRegistry,
  available: (mode: SessionMode) => boolean,
  plans: readonly PlanningRecord[],
  activeGoal?: GoalRecord,
): ModeSelectionOption[] {
  return modes.catalog().map((entry) => {
    const stockPreparation = entry.id === stockModes.design || entry.id === stockModes.plan;
    const preparation = stockPreparation
      ? plans.flatMap((plan) => {
          if (
            activeGoal?.status === 'preparing' &&
            activeGoal.planId &&
            plan.id !== activeGoal.planId
          )
            return [];
          const design = plan.stage === 'preparing' && plan.preparationOnly === true;
          if (
            !design &&
            (entry.id === stockModes.design ||
              !['preparing', 'prefill', 'finalize', 'awaiting-approval', 'rejected'].includes(
                plan.stage,
              ))
          )
            return [];
          return [
            {
              id: plan.id,
              title: plan.title,
              continuesDesign: design && entry.id === stockModes.plan,
            },
          ];
        })
      : undefined;
    return {
      ...entry,
      available:
        entry.id === noMode ||
        (available(entry.id) && !(activeGoal?.planId && preparation?.length === 0)),
      ...(preparation && { preparation }),
    };
  });
}

export function selectedPreparation(store: ModeStore, sessionId: string) {
  return store.record<{ planId?: string; documentMode?: SessionMode; modeRevision?: number }>(
    sessionId,
    'mode-preparation',
    'selected',
  );
}

export function focusPreparation(
  store: ModeStore,
  sessionId: string,
  documentMode: SessionMode,
  planId?: string,
): void {
  store.putRecord(sessionId, 'mode-preparation', {
    id: 'selected',
    planId: planId ?? selectedPreparation(store, sessionId)?.planId,
    documentMode,
    modeRevision: readSessionMode(store, sessionId).revision,
  });
}

export function sessionModeGuidance(
  modes: ModeRegistry,
  mode: SessionMode,
  access: NativeAccess['kind'],
  harness: ModeHarness,
  preparationMode?: SessionMode,
): { guidance: string; modeGuidance: ModeGuidanceSource[] } {
  const grant =
    access === 'checkout-write'
      ? 'You have an active approved checkout-bound assignment. Work within it.'
      : access === 'full-access'
        ? "Ordinary development can use the host account environment within the native harness's current permissions. Workflow operations still require their own authorization."
        : 'Native access is bounded. Use only the available investigation and preparation tools.';
  const text = [`LTCook Session Mode: ${mode}.`, grant];
  const modeGuidance: ModeGuidanceSource[] = [];
  const selected = modes.get(mode, harness);
  if (!selected && mode !== noMode)
    text.push('The selected Mode is unavailable. The user can select No-Mode.');
  let scopeModeId: string | undefined;
  for (const active of [
    selected,
    preparationMode ? modes.get(preparationMode, harness) : undefined,
  ]) {
    if (!active) continue;
    const { id: modeId, name, guidance } = active.manifest;
    if (modeId === stockModes.design || modeId === stockModes.plan) scopeModeId = modeId;
    modeGuidance.push({ scope: 'mode', modeId, path: guidance, kind: 'rule' });
    text.push(`## ${name}\n\n${active.guidance}`);
    for (const skill of active.skills) {
      modeGuidance.push({ scope: 'mode', modeId, path: skill.path, kind: 'skill' });
      text.push(`### ${skill.path}\n\n${skill.text}`);
    }
  }
  if (scopeModeId) {
    const checklist = modes.scopeChecklist;
    modeGuidance.push({ scope: 'mode', modeId: scopeModeId, path: checklist.path, kind: 'skill' });
    text.push(checklist.text);
  }
  return { guidance: text.join('\n\n'), modeGuidance };
}
