import { AsyncLocalStorage } from 'node:async_hooks';

/** A reservation and native admission both take effect before their first await. */
export function createTeamTransitionGate() {
  const active = new Map();
  const reservations = new Map();
  const owners = new Map();
  const currentMutation = new AsyncLocalStorage();

  function waitForAgent(agentId) {
    const reservation = owners.get(agentId);
    if (reservation && (!reservation.applying || currentMutation.getStore() !== reservation))
      return reservation.finished;
  }

  async function run(agentId, operation) {
    let waiting;
    while ((waiting = waitForAgent(agentId))) await waiting;
    active.set(agentId, (active.get(agentId) ?? 0) + 1);
    try {
      return await operation();
    } finally {
      const remaining = active.get(agentId) - 1;
      if (remaining) active.set(agentId, remaining);
      else active.delete(agentId);
    }
  }

  async function* waitThenStream(agentId, operation) {
    let waiting;
    while ((waiting = waitForAgent(agentId))) await waiting;
    // Calling streamAgent synchronously registers the native pending run. The
    // observed native run owns the turn after that point.
    yield* operation();
  }

  function reserve(requestId, agentIds, inspect) {
    const ids = [...new Set(agentIds)].sort();
    const previous = reservations.get(requestId);
    if (previous) {
      return previous.ids.length === ids.length && previous.ids.every((id, i) => ids[i] === id)
        ? { status: 'reserved' }
        : { status: 'conflict' };
    }
    const blockers = ids.flatMap((id) => {
      const reason = owners.has(id)
        ? 'Another Team change is already applying.'
        : (inspect(id) ?? (active.has(id) ? 'A native operation is being admitted.' : undefined));
      return reason ? [{ agentId: id, reason }] : [];
    });
    if (blockers.length) return { status: 'busy', blockers };
    const { promise: finished, resolve } = Promise.withResolvers();
    const reservation = { requestId, ids, finished, resolve, applying: false };
    reservations.set(requestId, reservation);
    for (const id of ids) owners.set(id, reservation);
    return { status: 'reserved' };
  }

  async function apply(requestId, agentId, operation) {
    const reservation = reservations.get(requestId);
    if (!reservation || owners.get(agentId) !== reservation || reservation.applying)
      throw new Error('The native Team change reservation does not match.');
    reservation.applying = true;
    try {
      return await currentMutation.run(reservation, operation);
    } finally {
      reservation.applying = false;
    }
  }

  function release(requestId) {
    const reservation = reservations.get(requestId);
    if (!reservation) return true;
    if (reservation.applying) return false;
    reservations.delete(requestId);
    for (const id of reservation.ids) owners.delete(id);
    reservation.resolve();
    return true;
  }

  function activeRequest(agentId) {
    const current = currentMutation.getStore();
    if (current?.applying && owners.get(agentId) === current) return current.requestId;
  }

  return {
    run,
    activeRequest,
    waitForAgent,
    waitThenStream,
    reserve,
    apply,
    release,
    hasReservations: () => reservations.size > 0,
  };
}

export const teamTransitions = createTeamTransitionGate();

export const teamTransitionPath = '/api/ltcook/team-transition';

const validId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 512;

/** This handler is registered only on the authenticated, patched loopback host. */
export function teamTransitionHandler({ inspect, reload, archive, available }) {
  return async (request, response) => {
    const { operation, requestId, agentIds, agentId, providerSessionId } = request.body ?? {};
    if (operation === 'status') {
      response.json({ status: 'ready' });
      return;
    }
    if (!validId(requestId)) {
      response.status(400).json({ status: 'invalid' });
      return;
    }
    if (
      operation === 'reserve' &&
      Array.isArray(agentIds) &&
      agentIds.length &&
      agentIds.every(validId)
    ) {
      const result = available()
        ? teamTransitions.reserve(requestId, agentIds, inspect)
        : { status: 'busy', blockers: [{ reason: 'Paseo maintenance is in progress.' }] };
      response.status(result.status === 'conflict' ? 409 : 200).json(result);
      return;
    }
    if (operation === 'release') {
      const released = teamTransitions.release(requestId);
      response.status(released ? 200 : 409).json({ status: released ? 'released' : 'busy' });
      return;
    }
    if (operation === 'archive' && validId(agentId)) {
      try {
        const archivedAt = await teamTransitions.apply(requestId, agentId, () => archive(agentId));
        response.json({ status: 'archived', agentId, archivedAt });
      } catch {
        response.status(409).json({ status: 'unverified' });
      }
      return;
    }
    if (operation === 'reload' && validId(agentId) && validId(providerSessionId)) {
      try {
        const receipt = await teamTransitions.apply(requestId, agentId, () =>
          reload(agentId, providerSessionId),
        );
        response.json({ status: 'reloaded', ...receipt });
      } catch {
        response.status(409).json({ status: 'unverified' });
      }
      return;
    }
    response.status(400).json({ status: 'invalid' });
  };
}
