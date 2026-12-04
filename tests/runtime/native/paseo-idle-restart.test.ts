import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { createIdleRestartGate } from '../../../paseo-patches/idle-restart/gate.mjs';
import { createTeamTransitionGate } from '../../../paseo-patches/idle-restart/team-transition.mjs';

test('pending admission and live turns prevent an idle reservation', async () => {
  const gate = createIdleRestartGate();
  const id = randomUUID();
  const admission = Promise.withResolvers<void>();
  const finished = gate.run(() => admission.promise);

  expect(gate.transition('reserve', id, () => 0)).toEqual({ status: 'busy', activeTurns: 1 });
  admission.resolve();
  await finished;
  expect(gate.transition('reserve', id, () => 2)).toEqual({ status: 'busy', activeTurns: 2 });
  expect(gate.transition('reserve', id, () => 0)).toEqual({ status: 'reserved' });
  expect(gate.transition('reserve', id, () => 0)).toEqual({ status: 'reserved' });
  await expect(gate.run(async () => {})).rejects.toThrow('reserved');
});

test('cold stream admission counts until its iterator closes', async () => {
  const gate = createIdleRestartGate();
  const id = randomUUID();
  const source = async function* () {
    yield 'first';
    yield 'second';
  };
  const iterator = gate.stream(source);

  expect(await iterator.next()).toEqual({ value: 'first', done: false });
  expect(gate.transition('reserve', id, () => 0)).toEqual({ status: 'busy', activeTurns: 1 });
  await iterator.return(undefined);
  expect(gate.transition('reserve', id, () => 0)).toEqual({ status: 'reserved' });
  await expect(gate.stream(source).next()).rejects.toThrow('reserved');
});

test('only the reservation owner can release or commit before expiry', () => {
  let now = 0;
  const gate = createIdleRestartGate(() => now);
  const owner = randomUUID();
  const other = randomUUID();

  expect(gate.transition('reserve', owner, () => 0)).toEqual({ status: 'reserved' });
  expect(gate.transition('reserve', other, () => 0)).toEqual({ status: 'unavailable' });
  expect(gate.transition('release', other, () => 0)).toEqual({ status: 'released' });
  expect(() => gate.assertOpen()).toThrow('reserved');

  now = 30_000;
  expect(gate.transition('commit', owner, () => 0)).toEqual({ status: 'unavailable' });
  expect(() => gate.assertOpen()).not.toThrow();
  expect(gate.transition('reserve', other, () => 0)).toEqual({ status: 'reserved' });
  expect(gate.transition('release', other, () => 0)).toEqual({ status: 'released' });
  expect(() => gate.assertOpen()).not.toThrow();
});

test('commit rechecks observed work and keeps admission closed after success', () => {
  let now = 0;
  const gate = createIdleRestartGate(() => now);
  const id = randomUUID();

  expect(gate.transition('reserve', id, () => 0)).toEqual({ status: 'reserved' });
  expect(gate.transition('commit', id, () => 1)).toEqual({ status: 'busy', activeTurns: 1 });
  expect(() => gate.assertOpen()).not.toThrow();
  expect(gate.transition('reserve', id, () => 0)).toEqual({ status: 'reserved' });
  expect(gate.transition('commit', id, () => 0)).toEqual({
    status: 'committed',
    dispatch: true,
  });
  expect(gate.transition('release', id, () => 0)).toEqual({ status: 'released' });
  now = 60_000;
  expect(gate.transition('commit', id, () => 0)).toEqual({ status: 'committed' });
  expect(() => gate.assertOpen()).toThrow('reserved');
});

test('a native Team reservation orders admission only for the affected agents', async () => {
  const gate = createTeamTransitionGate();
  const provider = new Map([['owner', 'original']]);
  const order: string[] = [];
  const admitted = Promise.withResolvers<void>();
  const existing = gate.run('owner', async () => {
    order.push(`admitted ${provider.get('owner')}`);
    await admitted.promise;
    order.push('completed');
  });
  const settled = () => undefined;
  expect(gate.reserve('request', ['owner', 'member'], settled)).toEqual({
    status: 'busy',
    blockers: [{ agentId: 'owner', reason: 'A native operation is being admitted.' }],
  });
  admitted.resolve();
  await existing;
  expect(gate.reserve('request', ['owner', 'member'], settled)).toEqual({ status: 'reserved' });
  expect(gate.reserve('request', ['member', 'owner'], settled)).toEqual({ status: 'reserved' });
  expect(gate.reserve('request', ['owner'], settled)).toEqual({ status: 'conflict' });
  expect(gate.reserve('other', ['member'], settled)).toMatchObject({ status: 'busy' });
  const queued = gate.run('owner', () => order.push(`queued ${provider.get('owner')}`));
  await gate.run('unrelated', () => order.push('unrelated'));
  const reload = Promise.withResolvers<void>();
  const switching = gate.apply('request', 'owner', () =>
    gate.run('owner', async () => {
      await reload.promise;
      provider.set('owner', 'replacement');
      order.push('verified');
    }),
  );
  expect(gate.release('request')).toBe(false);
  expect(gate.release('unrelated')).toBe(true);
  expect(order).toEqual(['admitted original', 'completed', 'unrelated']);
  reload.resolve();
  await switching;
  expect(order).toEqual(['admitted original', 'completed', 'unrelated', 'verified']);
  expect(gate.release('request')).toBe(true);
  await queued;
  expect(order).toEqual([
    'admitted original',
    'completed',
    'unrelated',
    'verified',
    'queued replacement',
  ]);
});

test('a deferred native stream opens once, after the current Team reservation releases', async () => {
  const gate = createTeamTransitionGate();
  expect(gate.reserve('request', ['owner'], () => undefined)).toEqual({ status: 'reserved' });
  let starts = 0;
  const stream = gate.waitThenStream('owner', async function* () {
    starts++;
    yield 'native event';
  });
  const item = stream.next();
  await Promise.resolve();
  expect(starts).toBe(0);
  expect(gate.release('request')).toBe(true);
  expect(await item).toEqual({ done: false, value: 'native event' });
  expect(await stream.next()).toEqual({ done: true, value: undefined });
  expect(starts).toBe(1);
});
