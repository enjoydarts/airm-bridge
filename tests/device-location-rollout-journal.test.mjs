import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import {
  confirmStockLocationRollout, createLocationRollout, recoverInterruptedLocationRollout, runLocationRollout,
  startLocationRollout,
} from '../device/scripts/release/location-rollout.ts';
import { openLocationRolloutJournal } from '../device/scripts/release/location-rollout-journal.ts';

const initial = createLocationRollout();
const revision = (number) => ({ locationRevision: number, weatherRevision: number });
const first = 'checkpoint-000000000001';
const second = 'checkpoint-000000000002';
const temporary = '.pending-000000000001-' + 'a'.repeat(32);

function directory(t) {
  const path = mkdtempSync(join(realpathSync(tmpdir()), 'airm-location-journal-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test('durably checkpoints one rollout with a reopened journal and rejects a stale CAS', async (t) => {
  const path = directory(t);
  const journal = openLocationRolloutJournal(path);
  assert.deepEqual(journal.load(), initial);
  const launched = [];
  const run = await runLocationRollout(initial, revision(5), {
    persist: journal.persist,
    launch(expected) {
      assert.deepEqual(openLocationRolloutJournal(path).load(), { status: 'starting', revision: expected });
      launched.push(expected);
      return 'applied';
    },
  });
  assert.deepEqual(launched, [5]);
  assert.deepEqual(openLocationRolloutJournal(path).load(), run);
  assert.deepEqual(readdirSync(path).sort(), [first, second]);
  assert.equal(readFileSync(join(path, first), 'utf8'), '{"status":"starting","revision":5}\n');
  assert.throws(() => journal.persist(initial, startLocationRollout(initial, revision(6))), /changed/i);
});

test('ignores unfinished scratch and recovers an interrupted start without relaunching', async (t) => {
  const path = directory(t);
  writeFileSync(join(path, temporary), '{"partial', { mode: 0o600 });
  const journal = openLocationRolloutJournal(path);
  assert.deepEqual(journal.load(), initial);
  const pending = startLocationRollout(initial, revision(1));
  journal.persist(initial, pending);
  const started = openLocationRolloutJournal(path).load();
  const recovered = recoverInterruptedLocationRollout(started);
  journal.persist(started, recovered);
  journal.persist(recovered, confirmStockLocationRollout(recovered, 1));
  const stock = openLocationRolloutJournal(path).load();
  assert.deepEqual(stock, { status: 'stable', activeRevision: null, attemptedThrough: 1 });
  assert.equal(startLocationRollout(stock, revision(1)), stock);
});

test('recognizes publication interrupted before the temporary link was removed', (t) => {
  const path = directory(t);
  writeFileSync(join(path, temporary), '{"status":"starting","revision":1}\n', { mode: 0o600 });
  linkSync(join(path, temporary), join(path, first));
  assert.deepEqual(openLocationRolloutJournal(path).load(), { status: 'starting', revision: 1 });
});

test('a single launch wins when two workers use the same on-disk checkpoint', { timeout: 5000 }, async (t) => {
  const path = directory(t);
  const barrier = new Int32Array(new SharedArrayBuffer(4));
  const journalModule = new URL('../device/scripts/release/location-rollout-journal.ts', import.meta.url).href;
  const rolloutModule = new URL('../device/scripts/release/location-rollout.ts', import.meta.url).href;
  const workerSource = `
    const { parentPort, workerData } = require('node:worker_threads');
    (async () => {
      const { openLocationRolloutJournal } = await import(workerData.journalModule);
      const { runLocationRollout } = await import(workerData.rolloutModule);
      const journal = openLocationRolloutJournal(workerData.path);
      const state = journal.load();
      parentPort.postMessage('ready');
      if (Atomics.wait(workerData.barrier, 0, 0, 3000) === 'timed-out') throw new Error('Missing barrier');
      try {
        await runLocationRollout(state, { locationRevision: 1, weatherRevision: 1 }, {
          persist: journal.persist,
          launch() { parentPort.postMessage('launched'); return 'applied'; },
        });
        parentPort.postMessage('applied');
      } catch (error) {
        if (error.message !== 'Location rollout checkpoint changed') throw error;
        parentPort.postMessage('conflict');
      }
    })().catch((error) => { throw error; });`;
  let ready = 0;
  let launches = 0;
  const attempts = [0, 1].map(() => new Promise((resolve, reject) => {
    const worker = new Worker(workerSource, { eval: true, workerData: { path, barrier, journalModule, rolloutModule } });
    t.after(() => worker.terminate());
    worker.on('error', reject);
    worker.on('message', (message) => {
      if (message === 'ready' && ++ready === 2) {
        Atomics.store(barrier, 0, 1);
        Atomics.notify(barrier, 0);
      }
      if (message === 'launched') launches++;
      if (message === 'applied' || message === 'conflict') resolve(message);
    });
  }));
  assert.deepEqual((await Promise.all(attempts)).sort(), ['applied', 'conflict']);
  assert.equal(launches, 1);
  assert.deepEqual(openLocationRolloutJournal(path).load(), { status: 'stable', activeRevision: 1, attemptedThrough: 1 });
});

test('refuses insecure directories, outside links, sequence gaps and invalid states', (t) => {
  const parent = directory(t);
  for (const name of ['permissive', 'symlink', 'gap', 'foreign-link', 'invalid', 'malformed']) {
    const path = join(parent, name);
    mkdirSync(path, { mode: name === 'permissive' ? 0o755 : 0o700 });
    const checkpoint = join(path, first);
    if (name === 'symlink') symlinkSync(parent, checkpoint);
    if (name === 'gap') writeFileSync(join(path, second), '{"status":"starting","revision":1}\n', { mode: 0o600 });
    if (name === 'foreign-link') {
      const outside = join(parent, 'outside');
      writeFileSync(outside, '{"status":"starting","revision":1}\n', { mode: 0o600 });
      linkSync(outside, checkpoint);
    }
    if (name === 'invalid') {
      writeFileSync(checkpoint, '{"status":"starting","revision":1,"label":"unexpected"}\n', { mode: 0o600 });
    }
    if (name === 'malformed') writeFileSync(checkpoint, 'private marker must not appear in errors', { mode: 0o600 });
    assert.throws(() => openLocationRolloutJournal(path).load(),
      name === 'malformed' ? { message: 'Invalid location rollout journal' } : { name: 'Error' }, name);
  }
});
