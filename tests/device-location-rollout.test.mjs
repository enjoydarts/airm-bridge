import assert from 'node:assert/strict';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import {
  confirmStockLocationRollout, createLocationRollout, finishLocationRollout, recoverInterruptedLocationRollout,
  runLocationRollout, startLocationRollout,
} from '../device/scripts/release/location-rollout.ts';

const snapshot = (revision) => ({ locationRevision: revision, weatherRevision: revision });

test('starts only a newer matching location and weather revision, once', () => {
  const initial = createLocationRollout(3);
  for (const value of [snapshot(2), snapshot(3), snapshot(0), snapshot(1.5), snapshot(NaN),
    snapshot(Number.MAX_SAFE_INTEGER + 1), { locationRevision: 4, weatherRevision: 5 }]) {
    assert.equal(startLocationRollout(initial, value), initial);
  }
  const pending = startLocationRollout(initial, snapshot(4));
  assert.deepEqual(pending, { status: 'starting', revision: 4 });
  assert.equal(startLocationRollout(pending, snapshot(4)), pending);
  assert.equal(startLocationRollout(pending, snapshot(5)), pending);
  assert.equal(finishLocationRollout(pending, 5, 'applied'), pending);
  assert.equal(confirmStockLocationRollout(pending, 4), pending);
  const applied = finishLocationRollout(pending, 4, 'applied');
  assert.deepEqual(applied, { status: 'stable', activeRevision: 4, attemptedThrough: 4 });
  assert.equal(finishLocationRollout(applied, 4, 'applied'), applied);
  assert.equal(startLocationRollout(applied, snapshot(4)), applied);
  assert.deepEqual(startLocationRollout(applied, snapshot(Number.MAX_SAFE_INTEGER)),
    { status: 'starting', revision: Number.MAX_SAFE_INTEGER });
});

test('requires matching stock recovery after a failure or uncertain outcome and suppresses retry', () => {
  const initial = createLocationRollout();
  for (const outcome of ['failed', 'unresolved']) {
    const pending = startLocationRollout(initial, snapshot(2));
    const waiting = finishLocationRollout(pending, 2, outcome);
    assert.deepEqual(waiting, { status: 'awaiting-stock', revision: 2 });
    assert.equal(startLocationRollout(waiting, snapshot(3)), waiting);
    assert.equal(finishLocationRollout(waiting, 2, 'applied'), waiting);
    assert.equal(confirmStockLocationRollout(waiting, 1), waiting);
    const stock = confirmStockLocationRollout(waiting, 2);
    assert.deepEqual(stock, { status: 'stable', activeRevision: null, attemptedThrough: 2 });
    assert.equal(startLocationRollout(stock, snapshot(1)), stock);
    assert.equal(startLocationRollout(stock, snapshot(2)), stock);
    assert.deepEqual(startLocationRollout(stock, snapshot(3)), { status: 'starting', revision: 3 });
  }
});

test('a controller restart requires stock confirmation before dispatching another location', () => {
  const stable = createLocationRollout(1);
  assert.equal(recoverInterruptedLocationRollout(stable), stable);
  const pending = startLocationRollout(stable, snapshot(2));
  const waiting = recoverInterruptedLocationRollout(JSON.parse(JSON.stringify(pending)));
  assert.deepEqual(waiting, { status: 'awaiting-stock', revision: 2 });
  assert.equal(recoverInterruptedLocationRollout(waiting), waiting);
  assert.equal(startLocationRollout(waiting, snapshot(3)), waiting);
  const stock = confirmStockLocationRollout(waiting, 2);
  assert.equal(startLocationRollout(stock, snapshot(2)), stock);
  assert.deepEqual(startLocationRollout(stock, snapshot(3)), { status: 'starting', revision: 3 });
});

test('persists a starting checkpoint before a single launch and persists its outcome', async () => {
  const checkpoint = Promise.withResolvers();
  const initial = createLocationRollout(1);
  const events = [];
  const run = runLocationRollout(initial, snapshot(2), {
    persist(_expected, state) {
      events.push(state);
      if (state.status === 'starting') return checkpoint.promise;
    },
    launch(revision) {
      events.push(revision);
      return 'applied';
    },
  });
  const starting = { status: 'starting', revision: 2 };
  assert.deepEqual(events, [starting]);
  checkpoint.resolve();
  const applied = { status: 'stable', activeRevision: 2, attemptedThrough: 2 };
  assert.deepEqual(await run, applied);
  assert.deepEqual(events, [starting, 2, applied]);

  const forbidden = () => assert.fail('An ineligible rollout must have no effects');
  for (const [state, next] of [[applied, snapshot(2)], [starting, snapshot(3)],
    [recoverInterruptedLocationRollout(starting), snapshot(3)], [applied, snapshot(NaN)],
    [applied, { locationRevision: 3, weatherRevision: 4 }]]) {
    assert.equal(await runLocationRollout(state, next, { persist: forbidden, launch: forbidden }), state);
  }
});

test('waiting for stock is saved after launch fails or its outcome is unclear', async () => {
  for (const launch of [() => 'failed', () => 'unresolved', async () => { throw new Error('Connection lost'); }]) {
    const persisted = [];
    let attempts = 0;
    const waiting = await runLocationRollout(createLocationRollout(1), snapshot(2), {
      persist: (_expected, state) => { persisted.push(state); },
      launch: async (revision) => {
        assert.equal(revision, 2);
        attempts++;
        return await launch();
      },
    });
    assert.equal(attempts, 1);
    assert.deepEqual(waiting, { status: 'awaiting-stock', revision: 2 });
    assert.deepEqual(persisted, [{ status: 'starting', revision: 2 }, waiting]);
  }
});

test('persistence failures propagate without dispatching before the checkpoint or retrying afterward', async () => {
  const initial = createLocationRollout(1);
  const failure = new Error('Storage unavailable');
  await assert.rejects(runLocationRollout(initial, snapshot(2), {
    persist: async () => { throw failure; },
    launch: () => assert.fail('Starting state was not persisted'),
  }), (error) => error === failure);

  let persisted = initial;
  let attempts = 0;
  await assert.rejects(runLocationRollout(initial, snapshot(2), {
    persist(expected, state) {
      assert.deepEqual(persisted, expected);
      if (state.status !== 'starting') throw failure;
      persisted = state;
    },
    launch() {
      attempts++;
      return 'applied';
    },
  }), (error) => error === failure);
  assert.equal(attempts, 1);
  assert.deepEqual(persisted, { status: 'starting', revision: 2 });
  assert.deepEqual(recoverInterruptedLocationRollout(persisted), { status: 'awaiting-stock', revision: 2 });
});

test('only one parallel rollout can claim the same persisted checkpoint', async () => {
  const initial = createLocationRollout(1);
  const conflict = new Error('Checkpoint changed');
  const launched = [];
  let checkpoint = structuredClone(initial);
  const operations = {
    persist(expected, next) {
      if (!isDeepStrictEqual(expected, checkpoint)) throw conflict;
      checkpoint = structuredClone(next);
    },
    async launch(revision) {
      launched.push(revision);
      return 'applied';
    },
  };
  const results = await Promise.allSettled([
    runLocationRollout(initial, snapshot(2), operations),
    runLocationRollout(initial, snapshot(2), operations),
  ]);
  const expected = { status: 'stable', activeRevision: 2, attemptedThrough: 2 };
  assert.deepEqual(results, [{ status: 'fulfilled', value: expected }, { status: 'rejected', reason: conflict }]);
  assert.deepEqual(launched, [2]);
  assert.deepEqual(checkpoint, expected);
});
