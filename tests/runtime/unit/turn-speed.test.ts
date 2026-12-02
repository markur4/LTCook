import { expect, test } from 'bun:test';
import {
  initialMeterState,
  reduceMeter,
  summarizeTurn,
} from '../../../runtime/src/paseo-plugin/turn-speed/client/meter';
import { bindPill, type PillView } from '../../../runtime/src/paseo-plugin/turn-speed/client/pill';
import { createAgentSpeedStore } from '../../../runtime/src/paseo-plugin/turn-speed/client/store';

test('agent speed updates on the two-second cadence and stops after the turn', async () => {
  const updates: Array<{ view: PillView; paintedAt: number }> = [];
  const store = createAgentSpeedStore({
    agentId: 'agent',
    cacheCounting: () => 'auto',
    now: Date.now,
  });
  const pill = bindPill(
    () => ({
      update: (view) => updates.push({ view, paintedAt: performance.now() }),
      remove: () => {},
    }),
    store,
    () => ({
      liveWindowSec: 2,
      numerator: 'live',
      showIdlePills: false,
      tokenFormat: 'compact',
      showCacheInPill: false,
      maxPlausibleTokPerSec: 400,
    }),
    Date.now,
  );
  try {
    store.dispatch({ t: 'turn_started', at: Date.now(), turnId: 'turn' });
    expect(updates).toHaveLength(1);
    const startPaint = updates[0].paintedAt;
    const text = 'a'.repeat(200);
    store.dispatch({ t: 'text', at: Date.now(), key: 'message', text, delta: true });
    await Bun.sleep(300);
    store.dispatch({ t: 'text', at: Date.now(), key: 'message', text, delta: true });
    await Bun.sleep(2000);
    expect(updates).toHaveLength(2);
    expect(updates[1].paintedAt - startPaint).toBeGreaterThanOrEqual(1900);
    expect(updates[1].view.label).toMatch(/^≈\s*\d+(?:\.\d+)? tok\/s$/);
    expect(updates[1].view.title).toContain('≈134 tok');
    store.dispatch({ t: 'turn_ended', at: Date.now(), kind: 'completed', turnId: 'turn' });
    expect(updates.at(-1)?.view.icon).toBe('Activity');
    const finishedUpdates = updates.length;
    await Bun.sleep(2100);
    expect(updates).toHaveLength(finishedUpdates);
  } finally {
    pill.destroy();
  }
}, 7000);

test('counts Unicode code points across text snapshots and split stream fragments', () => {
  for (const delta of [false, true]) {
    let meter = reduceMeter(initialMeterState(), { t: 'turn_started', at: 0, turnId: 'turn' });
    meter = reduceMeter(meter, {
      t: 'text',
      at: 100,
      key: 'text',
      text: 'a😀b\uD83D',
      delta,
    });
    meter = reduceMeter(meter, {
      t: 'text',
      at: 200,
      key: 'text',
      text: delta ? '\uDE00cd' : 'a😀b😀cd',
      delta,
    });
    expect(meter.totalChars).toBe(6);
    expect(summarizeTurn(meter, 300).estTokens).toBe(2);
  }
});

test('preserves reported counts regardless of the volume of streamed reasoning', () => {
  for (const output of [200, 15]) {
    let meter = reduceMeter(initialMeterState(), { t: 'turn_started', at: 0, turnId: 'turn' });
    meter = reduceMeter(meter, {
      t: 'text',
      at: 100,
      key: 'reasoning',
      text: '😀'.repeat(600),
      kind: 'reasoning',
    });
    expect(summarizeTurn(meter, 1000).estTokens).toBe(200);
    meter = reduceMeter(meter, {
      t: 'turn_ended',
      at: 1100,
      kind: 'completed',
      usage: { output },
    });
    const result = summarizeTurn(meter, 1100);
    expect(result.outTokens).toBe(output);
    expect(result.estTokens).toBe(output);
    expect(result.approx).toBe(false);
  }
});

test('preserves measured output when the usage event has no measurable decode window', () => {
  let meter = reduceMeter(initialMeterState(), { t: 'turn_started', at: 0, turnId: 'turn' });
  meter = reduceMeter(meter, { t: 'text', at: 10, key: 'text', text: 'a😀b' });
  meter = reduceMeter(meter, { t: 'turn_ended', at: 20, kind: 'completed', usage: { output: 4 } });
  const result = summarizeTurn(meter, 20);
  expect(result.outTokens).toBe(4);
  expect(result.estTokens).toBe(4);
  expect(result.approx).toBe(false);
  expect(result.tokPerSecDecode).toBeNull();
});
