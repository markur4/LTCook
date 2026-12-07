import type { ModeGuidanceSource } from '../guidance-api/index.js';
import type { ModeRegistry } from '../integrations/mode-loader.js';
import { canonicalModeId, noMode, type ModeHarness } from '../mode-api/index.js';
import type { CoordinationStore } from '../storage/coordination.js';
import type { NativeAccess, SessionMode, SessionModeState } from '../workflow-api/index.js';

const recordKind = 'session-mode';
const recordId = 'mode';
type ModeStore = Pick<CoordinationStore, 'record' | 'commitSessionMode'>;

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
): SessionModeState {
  const current = readSessionMode(store, sessionId);
  if (current.revision !== expectedRevision)
    throw new Error('Session Mode changed. Refresh the Session before retrying.');
  const id = canonicalModeId(mode);
  const next = id === current.mode ? current : { mode: id, revision: current.revision + 1 };
  if (commitPreparation || next !== current)
    store.commitSessionMode(sessionId, next, commitPreparation);
  return next;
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
        ? 'Ordinary development can use the host account environment. Workflow operations still require their own authorization.'
        : 'Native access is bounded. Use only the available investigation and preparation tools.';
  const text = [`LTCook Session Mode: ${mode}.`, grant];
  const modeGuidance: ModeGuidanceSource[] = [];
  const selected = modes.get(mode, harness);
  if (!selected && mode !== noMode)
    text.push('The selected Mode is unavailable. The user can select No Mode.');
  for (const active of [
    selected,
    preparationMode ? modes.get(preparationMode, harness) : undefined,
  ]) {
    if (!active) continue;
    const { id: modeId, name, guidance } = active.manifest;
    modeGuidance.push({ scope: 'mode', modeId, path: guidance, kind: 'rule' });
    text.push(`## ${name}\n\n${active.guidance}`);
    for (const skill of active.skills) {
      modeGuidance.push({ scope: 'mode', modeId, path: skill.path, kind: 'skill' });
      text.push(`### ${skill.path}\n\n${skill.text}`);
    }
  }
  return { guidance: text.join('\n\n'), modeGuidance };
}
