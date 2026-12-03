import type { CoordinationStore } from '../storage/coordination.js';
import type { SessionMode, SessionModeState } from '../workflow-api/index.js';

const recordKind = 'session-mode';
const recordId = 'mode';
type ModeStore = Pick<CoordinationStore, 'record' | 'putRecord'>;

export function readSessionMode(store: ModeStore, sessionId: string): SessionModeState {
  const state = store.record<SessionModeState>(sessionId, recordKind, recordId);
  return state ? { mode: state.mode, revision: state.revision } : { mode: 'chat', revision: 0 };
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
  if (mode === current.mode) return current;
  const next = { mode, revision: current.revision + 1 };
  store.putRecord(sessionId, recordKind, { ...next, id: recordId });
  return next;
}

const guidance = {
  chat: 'Use permitted discussion and investigation. Follow current Task authority for execution.',
  design: 'Develop the registered Design and use only authorized preparation validation paths.',
  plan: 'Prepare the registered Plan, resolve blocking decisions and request exact approval.',
  goal: 'Follow the authorized Goal and Plan. Continue eligible work from accepted runtime evidence.',
} satisfies Record<SessionMode, string>;

export function sessionModeGuidance(
  mode: SessionMode,
  execution: boolean,
  chatWrite = false,
): string {
  const task = execution
    ? 'You have an active approved checkout-bound assignment. Work within it.'
    : chatWrite
      ? 'Ordinary edits and local tests are available inside the verified checkout when native permissions allow. Workflow documents and operations use their existing authorization.'
      : '';
  return [`LTCook Session Mode: ${mode}.`, guidance[mode], task].filter(Boolean).join(' ');
}
