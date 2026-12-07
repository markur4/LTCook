import type { ModeRegistry } from '../integrations/mode-loader.js';
import { canonicalModeId, noMode } from '../mode-api/index.js';
import type { CoordinationStore } from '../storage/coordination.js';
import type { NativeAccess, SessionMode, SessionModeState } from '../workflow-api/index.js';

const recordKind = 'session-mode';
const recordId = 'mode';
type ModeStore = Pick<CoordinationStore, 'record' | 'putRecord'>;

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
): SessionModeState {
  const current = readSessionMode(store, sessionId);
  if (current.revision !== expectedRevision)
    throw new Error('Session Mode changed. Refresh the Session before retrying.');
  const id = canonicalModeId(mode);
  if (id === current.mode) return current;
  const next = { mode: id, revision: current.revision + 1 };
  store.putRecord(sessionId, recordKind, { ...next, id: recordId });
  return next;
}

export function sessionModeGuidance(
  modes: ModeRegistry,
  mode: SessionMode,
  access: NativeAccess['kind'],
): string {
  const grant =
    access === 'checkout-write'
      ? 'You have an active approved checkout-bound assignment. Work within it.'
      : access === 'full-access'
        ? 'Ordinary development can use the host account environment. Workflow operations still require their own authorization.'
        : 'Native access is bounded. Use only the available investigation and preparation tools.';
  const guidance =
    mode === noMode
      ? ''
      : (modes.get(mode)?.guidance ??
        'The selected Mode is unavailable. The user can select No Mode.');
  return [`LTCook Session Mode: ${mode}.`, guidance, grant].filter(Boolean).join(' ');
}
