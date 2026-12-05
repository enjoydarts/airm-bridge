import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createLocalWorker, loadFixtures } from '../apps/api/runtime.mjs';

const run = promisify(execFile);
const directory = await mkdtemp(join(tmpdir(), 'airm-qt-tls-'));
const fixtureDirectory = fileURLToPath(new URL('../fixtures/synthetic/', import.meta.url));
const digest = createHash('sha256').update('a'.repeat(64)).digest('hex');
const [client, observer, router] = process.argv.slice(2);
let worker;

try {
  assert.ok(client && observer && router, 'Pass the standalone Qt client, observer, and fixture routing paths');
  const certificate = join(directory, 'server.pem');
  const key = join(directory, 'server.key');
  const ca = join(directory, 'ca.pem');
  const extensions = join(directory, 'server.ext');
  await writeFile(extensions, 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n', { mode: 0o600 });
  const openssl = (...args) => run('openssl', args, { cwd: directory, timeout: 10000 });
  await openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '1',
    '-subj', '/CN=AirM-Bridge ephemeral test CA', '-keyout', 'ca.key', '-out', ca,
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign');
  await openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes',
    '-subj', '/CN=AirM-Bridge loopback fixture Worker', '-keyout', key, '-out', 'server.csr');
  await openssl('x509', '-req', '-in', 'server.csr', '-CA', ca, '-CAkey', 'ca.key', '-CAcreateserial',
    '-days', '1', '-sha256', '-extfile', extensions, '-out', certificate);

  worker = createLocalWorker({
    fixtures: await loadFixtures(fixtureDirectory), digest,
    tls: { httpsKeyPath: key, httpsCertPath: certificate },
  });
  const origin = (await worker.ready).origin;
  assert.ok(origin.startsWith('https://127.0.0.1:'));

  const options = { timeout: 45000, env: { ...process.env } };
  delete options.env.LD_PRELOAD;
  const plain = await run(client, [origin, ca, 'fixture-suite', fixtureDirectory], options);
  assert.equal(plain.stdout, '7 fixture responses matched\n');
  assert.equal(plain.stderr, '');

  options.env.LD_PRELOAD = resolve(observer);
  const observed = await run(client, [origin, ca, 'fixture-suite', fixtureDirectory], options);
  assert.equal(observed.stdout, plain.stdout);
  assert.equal(observed.stderr, '');

  options.env.LD_PRELOAD = resolve(router);
  const isolated = await run(client, [origin, ca, 'fixture-suite-isolated', fixtureDirectory], options);
  assert.equal(isolated.stdout, plain.stdout);
  assert.equal(isolated.stderr, '');

  options.env.LD_PRELOAD = resolve(router) + ':' + resolve(observer);
  const isolatedObserved = await run(client, [origin, ca, 'fixture-suite-isolated', fixtureDirectory], options);
  assert.equal(isolatedObserved.stdout, plain.stdout);
  assert.equal(isolatedObserved.stderr, [
    'locate', 'searchCity', 'weatherNow', 'hourlyForecasts', 'dailyForecasts', 'hourlyForecasts', 'dailyForecasts',
  ].map((path) => `airm-bridge: observed Qt GET /daily/${path}\n`).join(''));
  console.log('ARM64 Qt matched all 7 HTTPS Worker responses through the direct and isolated reply paths.');
} finally {
  try {
    await worker?.dispose();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
