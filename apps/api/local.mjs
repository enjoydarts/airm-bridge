import { createHash } from 'node:crypto';
import { buildDisplayFixtures } from './display-fixtures.mjs';
import { createLocalWorker, loadFixtures } from './runtime.mjs';

const token = process.env.AIRMBRIDGE_FIXTURE_TOKEN;
if (!token || !/^[a-f0-9]{64}$/u.test(token)) {
  throw new Error('Set AIRMBRIDGE_FIXTURE_TOKEN to a fresh 32-byte hex fixture credential.');
}

const displayAt = process.env.AIRMBRIDGE_FIXTURE_AT;
if (displayAt !== undefined && process.env.AIRMBRIDGE_FIXTURE_DIR !== undefined) {
  throw new Error('AIRMBRIDGE_FIXTURE_AT uses the public synthetic fixtures.');
}
const input = await loadFixtures();
const fixtures = displayAt === undefined ? input : buildDisplayFixtures(input, displayAt);
const digest = createHash('sha256').update(token).digest('hex');
const worker = createLocalWorker({ fixtures, digest, port: 8787 });
try {
  const origin = await worker.ready;
  const health = await worker.dispatchFetch(new URL('/daily/locate', origin), {
    headers: { Authorization: `Bearer ${token}` },
  });
  await health.body?.cancel();
  if (!health.ok) throw new Error('The fixture Worker failed its startup check.');
  console.log(`AirM-Bridge fixture Worker listening on ${origin.origin}`);
} catch (error) {
  await worker.dispose();
  throw error;
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => { await worker.dispose(); });
}
