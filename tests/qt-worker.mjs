import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildDisplayFixtures } from '../apps/api/display-fixtures.ts';
import { createLocalWorker, loadFixtures } from '../apps/api/runtime.mjs';
import { createStagingFixtureHandler } from '../apps/api/staging-fixtures.ts';

assert.notEqual(process.getuid?.(), 0, 'The Qt integration test must use an unprivileged user');
const run = promisify(execFile);
const directory = await mkdtemp(join(tmpdir(), 'airm-qt-tls-'));
const fixtureDirectory = fileURLToPath(new URL('../fixtures/synthetic/', import.meta.url));
const digest = createHash('sha256').update('a'.repeat(64)).digest('hex');
const [client, observer, router] = process.argv.slice(2);
let worker;

function applicationStderr(stderr) {
  // Qt 5.14 can attempt to register the same converter from multiple HTTPS threads.
  const existingConverter = 'Type conversion already registered from type QSharedPointer<QNetworkSession> to type QObject*\n';
  return stderr.split(existingConverter).join('');
}

async function checkStaging({ ca, caKey, options, openssl }) {
  const host = 'airm-bridge-fixtures-staging.fixture.workers.dev';
  const origin = `https://${host}`;
  assert.deepEqual((await lookup(host, { all: true })).map(({ address }) => address), ['127.0.0.1']);
  const token = 'b'.repeat(64);
  const startedAt = '2026-12-05T14:18:00.000Z';
  const expiresAt = '2026-12-05T14:48:00.000Z';
  let now = Date.parse(startedAt);
  const env = {
    FIXTURE_ORIGIN: origin, FIXTURE_STARTED_AT: startedAt, FIXTURE_EXPIRES_AT: expiresAt,
    FIXTURE_TOKEN_SHA256: createHash('sha256').update(token).digest('hex'),
  };
  const bindings = createStagingFixtureHandler(() => now);
  const expectedDirectory = join(directory, 'expected-staging');
  await mkdir(expectedDirectory);
  const fixtures = buildDisplayFixtures(await loadFixtures(fixtureDirectory), startedAt);
  const names = {
    locate: 'locate', searchCity: 'search-city', weatherNow: 'weather-now',
    hourlyWeather: 'hourly-weather', dailyWeather: 'daily-weather', hourlyAqiUs: 'hourly-aqi-us', dailyAqiUs: 'daily-aqi-us',
  };
  for (const [name, file] of Object.entries(names)) {
    await writeFile(join(expectedDirectory, `${file}.json`), JSON.stringify(fixtures[name]));
  }

  const key = join(directory, 'staging.key');
  const cert = join(directory, 'staging.pem');
  const extensions = join(directory, 'staging.ext');
  await writeFile(extensions, `subjectAltName=DNS:${host}\nextendedKeyUsage=serverAuth\n`, { mode: 0o600 });
  await openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=AirM-Bridge staging test',
    '-keyout', key, '-out', 'staging.csr');
  await openssl('x509', '-req', '-in', 'staging.csr', '-CA', ca, '-CAkey', caKey, '-CAcreateserial',
    '-days', '1', '-sha256', '-extfile', extensions, '-out', cert);

  const requests = [];
  const server = createServer({ cert: await readFile(cert), key: await readFile(key) }, async (incoming, outgoing) => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (typeof value === 'string') headers.set(name, value);
    }
    requests.push({ path: incoming.url, credentials: headers.get('Authorization') === `Bearer ${token}`,
      vendorHeaders: ['app-sign', 'cookie', 'x-device-id'].some((name) => headers.has(name)) });
    const response = bindings(new Request(origin + incoming.url, { headers, method: incoming.method }), env);
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(await response.text());
  });
  server.listen(443, '127.0.0.1');
  await once(server, 'listening');
  const args = ['--staging-fixture-suite', origin, expectedDirectory];
  async function command(arguments_, credential = origin + '\n' + token + '\n', preload = true) {
    return new Promise((resolve, reject) => {
      const env = { ...options.env };
      if (!preload) delete env.LD_PRELOAD;
      const child = execFile(client, arguments_, { ...options, env }, (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stdout, stderr }));
        else resolve({ stdout, stderr: applicationStderr(stderr) });
      });
      child.stdin.on('error', () => {});
      child.stdin.end(credential);
    });
  }
  try {
    await assert.rejects(command([...args, ca], undefined, false), { code: 1 });
    await assert.rejects(command([...args, ca], origin + '\n' + 'a'.repeat(63) + '\n'), { code: 1 });
    await assert.rejects(command(args), { code: 1 });
    assert.deepEqual(requests, []);
    assert.deepEqual(await command([...args, ca]), { stdout: '7 fixture responses matched\n', stderr: '' });
    const city = 'city_id=test_bridgeville';
    assert.deepEqual(requests.map(({ path }) => path).sort(), [
      '/daily/locate', '/daily/searchCity?name=Riverton', `/daily/weatherNow?${city}`,
      `/daily/hourlyForecasts?${city}&metric=weather`, `/daily/dailyForecasts?${city}&metric=weather`,
      `/daily/hourlyForecasts?${city}&metric=aqi_us`, `/daily/dailyForecasts?${city}&metric=aqi_us`,
    ].sort());
    assert.ok(requests.every(({ credentials, vendorHeaders }) => credentials && !vendorHeaders));

    requests.length = 0;
    now = Date.parse(expiresAt);
    await assert.rejects(command([...args, ca]), { code: 1 });
    assert.ok(requests.length > 0);
    assert.ok(requests.every(({ credentials, vendorHeaders }) => credentials && !vendorHeaders));
    console.log('ARM64 Qt matched all 7 staging responses and confirmed request isolation, TLS rejection and expiry.');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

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
  assert.equal(applicationStderr(plain.stderr), '');

  options.env.LD_PRELOAD = resolve(observer);
  const observed = await run(client, [origin, ca, 'fixture-suite', fixtureDirectory], options);
  assert.equal(observed.stdout, plain.stdout);
  assert.equal(applicationStderr(observed.stderr), '');

  options.env.LD_PRELOAD = resolve(router);
  const isolated = await run(client, [origin, ca, 'fixture-suite-isolated', fixtureDirectory], options);
  assert.equal(isolated.stdout, plain.stdout);
  assert.equal(applicationStderr(isolated.stderr), '');

  options.env.LD_PRELOAD = resolve(router) + ':' + resolve(observer);
  const isolatedObserved = await run(client, [origin, ca, 'fixture-suite-isolated', fixtureDirectory], options);
  assert.equal(isolatedObserved.stdout, plain.stdout);
  assert.equal(applicationStderr(isolatedObserved.stderr), [
    'locate', 'searchCity', 'weatherNow', 'hourlyForecasts', 'dailyForecasts', 'hourlyForecasts', 'dailyForecasts',
  ].map((path) => `airm-bridge: observed Qt GET /daily/${path}\n`).join(''));
  console.log('ARM64 Qt matched all 7 HTTPS Worker responses through the direct and isolated reply paths.');
  options.env.LD_PRELOAD = resolve(router);
  await checkStaging({ ca, caKey: join(directory, 'ca.key'), options, openssl });
} finally {
  try {
    await worker?.dispose();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
