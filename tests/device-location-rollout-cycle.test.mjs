import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runLocationRolloutCycle } from '../device/scripts/release/location-rollout-cycle.ts';
import { openLocationRolloutJournal } from '../device/scripts/release/location-rollout-journal.ts';
import { createLocationRollout, startLocationRollout } from '../device/scripts/release/location-rollout.ts';

function journalFor(t) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'airm-rollout-cycle-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return openLocationRolloutJournal(directory);
}
const revision = (value) => ({ locationRevision: value, weatherRevision: value });

test('uses the durable checkpoint when polling and applies only a new matched revision', async (t) => {
  const journal = journalFor(t);
  let offered = revision(4);
  const seen = [];
  const ops = {
    read(after) { seen.push(['poll', after]); return offered; },
    launch(expected) {
      seen.push(['start', expected]);
      assert.deepEqual(journal.load(), { status: 'starting', revision: expected });
      return 'applied';
    },
    verifyStock() { assert.fail('unexpected recovery'); },
  };
  assert.deepEqual(await runLocationRolloutCycle(journal, ops), createLocationRollout(4));
  assert.deepEqual(await runLocationRolloutCycle(journal, ops), createLocationRollout(4));
  offered = { locationRevision: 5, weatherRevision: 6 };
  assert.deepEqual(await runLocationRolloutCycle(journal, ops), createLocationRollout(4));
  offered = null;
  assert.deepEqual(await runLocationRolloutCycle(journal, ops), createLocationRollout(4));
  assert.deepEqual(seen, [['poll', 0], ['start', 4], ['poll', 4], ['poll', 4], ['poll', 4]]);
});

test('checks stock recovery in a separate cycle before polling or relaunching', async (t) => {
  const journal = journalFor(t);
  const stable = journal.load();
  journal.persist(stable, startLocationRollout(stable, revision(4)));
  let confirmed = false;
  const ops = {
    verifyStock(expected) {
      assert.deepEqual(journal.load(), { status: 'awaiting-stock', revision: expected });
      return confirmed;
    },
    read() { assert.fail('poll before recovery is complete'); },
    launch() { assert.fail('interrupted launch must not be retried'); },
  };
  assert.deepEqual(await runLocationRolloutCycle(journal, ops), { status: 'awaiting-stock', revision: 4 });
  confirmed = true;
  assert.deepEqual(await runLocationRolloutCycle(journal, ops), {
    status: 'stable', activeRevision: null, attemptedThrough: 4,
  });

  const launch = [];
  const next = { ...ops, read(after) { assert.equal(after, 4); return revision(5); },
    launch(expected) { launch.push(expected); return 'applied'; } };
  assert.deepEqual(await runLocationRolloutCycle(journal, next), createLocationRollout(5));
  assert.deepEqual(launch, [5]);
});

test('leaves the checkpoint awaiting stock if stock verification is unavailable', async (t) => {
  const journal = journalFor(t);
  const stable = journal.load();
  journal.persist(stable, startLocationRollout(stable, revision(8)));
  const unavailable = new Error('temporary observation failure');
  await assert.rejects(runLocationRolloutCycle(journal, {
    verifyStock() { throw unavailable; },
    read() { assert.fail('unexpected poll'); },
    launch() { assert.fail('unexpected launch'); },
  }), (error) => error === unavailable);
  assert.deepEqual(journal.load(), { status: 'awaiting-stock', revision: 8 });
});

test('the cycle runs under the Linux lock while a second controller is refused',
  { skip: process.platform !== 'linux' }, (t) => {
    const directory = mkdtempSync(join(realpathSync(tmpdir()), 'airm-locked-cycle-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const wrapper = fileURLToPath(new URL('../device/scripts/release/location-rollout-lock.sh', import.meta.url));
    const cycle = new URL('../device/scripts/release/location-rollout-cycle.ts', import.meta.url).href;
    const journal = new URL('../device/scripts/release/location-rollout-journal.ts', import.meta.url).href;
    const script = `
      import assert from 'node:assert/strict';
      import { spawnSync } from 'node:child_process';
      import { runLocationRolloutCycle } from ${JSON.stringify(cycle)};
      import { openLocationRolloutJournal } from ${JSON.stringify(journal)};
      const [directory, wrapper] = process.argv.slice(1);
      const state = await runLocationRolloutCycle(openLocationRolloutJournal(directory), {
        async read() { return { locationRevision: 1, weatherRevision: 1 }; },
        launch() {
          assert.equal(spawnSync('/bin/sh', [wrapper, directory, '--', '/bin/true']).status, 75);
          return 'applied';
        },
        verifyStock() { assert.fail('unexpected recovery'); },
      });
      assert.deepEqual(state, { status: 'stable', activeRevision: 1, attemptedThrough: 1 });
    `;
    const run = spawnSync('/bin/sh', [wrapper, directory, '--', process.execPath, '--input-type=module', '-e',
      script, directory, wrapper], { encoding: 'utf8', timeout: 5000 });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(openLocationRolloutJournal(directory).load(), createLocationRollout(1));
  });
