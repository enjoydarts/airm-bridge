import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  loadSensorFixture, sensorHistory, sensorJson, sensorMqttMessage, sensorPrometheus,
} from '../device/sensors/export.ts';

const capturedAt = '2026-12-05T03:04:05.000Z';
const cli = fileURLToPath(new URL('../device/sensors/cli.ts', import.meta.url));

function fakeRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'airm-sensors-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function fixture(root, name, readings = {}, timestamp = capturedAt) {
  const directory = join(root, name);
  const values = join(directory, 'readings');
  mkdirSync(values, { recursive: true });
  writeFileSync(join(directory, 'snapshot.json'), JSON.stringify({
    format: 'airm-bridge-synthetic-sensors-v1', capturedAt: timestamp,
  }));
  for (const [sensor, value] of Object.entries(readings)) writeFileSync(join(values, sensor), value);
  return directory;
}

test('projects only fixed raw sensor names and distinguishes zero, missing, and invalid readings', (t) => {
  const root = fakeRoot(t);
  const source = fixture(root, 'snapshot', {
    temperature: '-3.125\n', pm25: '0\n', co2: 'NaN', light: '9'.repeat(65),
    Snow2: 'private stock fixture', unrelated: 'private-key-test',
  });
  const snapshot = loadSensorFixture(source);
  assert.equal(snapshot.capturedAt, capturedAt);
  assert.equal(snapshot.source, 'synthetic-fixture');
  assert.deepEqual(snapshot.readings.map(({ name }) => name), [
    'temperature', 'humidity', 'co2', 'pm25', 'pm10', 'tvoc', 'etvoc', 'noise', 'pmv', 'light', 'battery',
  ]);
  const readings = Object.fromEntries(snapshot.readings.map(({ name, ...reading }) => [name, reading]));
  assert.deepEqual(readings.temperature, { status: 'ok', value: -3.125, unit: null });
  assert.deepEqual(readings.pm25, { status: 'ok', value: 0, unit: null });
  assert.deepEqual(readings.humidity, { status: 'missing', value: null, unit: null });
  assert.deepEqual(readings.co2, { status: 'invalid', value: null, unit: null });
  assert.deepEqual(readings.light, { status: 'invalid', value: null, unit: null });
  assert.equal(sensorJson(source).includes('private'), false);
});

test('requires a synthetic marker and never follows stock, symlinked, or hard-linked inputs', (t) => {
  const root = fakeRoot(t);
  mkdirSync(join(root, 'userdata/etc/debug'), { recursive: true });
  writeFileSync(join(root, 'userdata/etc/debug/temperature'), '92');
  assert.throws(() => loadSensorFixture(root), /Invalid synthetic fixture metadata/);

  const source = fixture(root, 'snapshot', { pm25: '1e300', pm10: '1e-999' });
  const external = join(root, 'numeric-secret');
  writeFileSync(external, '1234567');
  symlinkSync(external, join(source, 'readings/temperature'));
  linkSync(external, join(source, 'readings/humidity'));
  mkdirSync(join(source, 'readings/light'));
  const snapshot = loadSensorFixture(source);
  for (const name of ['temperature', 'humidity', 'pm25', 'pm10', 'light']) {
    assert.equal(snapshot.readings.find((reading) => reading.name === name).status, 'invalid');
  }
  assert.equal(sensorJson(source).includes('1234567'), false);
  const linked = join(root, 'linked-snapshot');
  symlinkSync(source, linked);
  assert.throws(() => loadSensorFixture(linked), /Invalid synthetic fixture root/);
  const badTime = fixture(root, 'bad-time', {}, '2027-02-29T00:00:00.000Z');
  assert.throws(() => loadSensorFixture(badTime), /Invalid synthetic fixture metadata/);
});

test('renders Prometheus samples without a guessed unit or device timestamp', (t) => {
  const source = fixture(fakeRoot(t), 'snapshot', { pm25: '0', etvoc: 'unknown', battery: '99.42' });
  assert.equal(sensorPrometheus(source), [
    '# HELP airm_bridge_fixture_sensor_raw Raw numeric value from a synthetic sensor fixture.',
    '# TYPE airm_bridge_fixture_sensor_raw gauge',
    'airm_bridge_fixture_sensor_raw{sensor="pm25"} 0',
    'airm_bridge_fixture_sensor_raw{sensor="battery"} 99.42',
    '',
  ].join('\n'));
});

test('prepares a bounded, non-retained MQTT descriptor without taking connection settings', (t) => {
  const source = fixture(fakeRoot(t), 'snapshot', { co2: '420' });
  const message = sensorMqttMessage(source);
  assert.deepEqual(Object.keys(message).sort(), ['payload', 'qos', 'retain', 'topic']);
  assert.equal(message.topic, 'airm-bridge/fixtures/sensors/v1');
  assert.equal(message.qos, 0);
  assert.equal(message.retain, false);
  assert.ok(Buffer.byteLength(message.payload) <= 4096);
  assert.deepEqual(JSON.parse(message.payload), JSON.parse(sensorJson(source)));
});

test('publishes one synthetic MQTT payload with fixed loopback settings and isolated client options', (t) => {
  const root = fakeRoot(t);
  const source = fixture(root, 'snapshot', { pm25: '0', co2: 'invalid' });
  const publisher = join(root, 'mosquitto_pub');
  writeFileSync(publisher, [
    '#!/bin/sh',
    'test -z "${XDG_CONFIG_HOME-}" && test -z "${AIRMBRIDGE_TEST_SECRET-}" || exit 2',
    'printf "%s\\n" "$@" > "$0.args"',
    '/bin/cat > "$0.stdin"',
    '',
  ].join('\n'), { mode: 0o700 });
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8', timeout: 7000,
    env: { ...process.env, PATH: root, XDG_CONFIG_HOME: root, AIRMBRIDGE_TEST_SECRET: 'discarded fixture' },
  });
  for (const args of [['--port', '0'], ['--port', '65536'], ['--port', '1e3'], ['--host', 'example.test']]) {
    const invalid = run('publish-mqtt', '--fixture-root', source, ...args);
    assert.equal(invalid.status, 1, invalid.stderr);
    assert.equal(invalid.stdout, '');
    assert.equal(existsSync(publisher + '.args'), false);
  }
  const invalid = run('publish-mqtt', '--fixture-root', root);
  assert.equal(invalid.status, 1);
  assert.equal(existsSync(publisher + '.args'), false);

  const result = run('publish-mqtt', '--fixture-root', source, '--port', '21883');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
  assert.deepEqual(readFileSync(publisher + '.args', 'utf8').trimEnd().split('\n'), [
    '-o', devNull, '-h', '127.0.0.1', '-p', '21883', '-V', 'mqttv311',
    '-t', 'airm-bridge/fixtures/sensors/v1', '-q', '0', '-s',
  ]);
  assert.equal(readFileSync(publisher + '.stdin', 'utf8'), sensorJson(source));
});

test('reports missing and failed MQTT clients without exposing their output', (t) => {
  const root = fakeRoot(t);
  const source = fixture(root, 'snapshot');
  const run = () => spawnSync(process.execPath, [cli, 'publish-mqtt', '--fixture-root', source], {
    encoding: 'utf8', timeout: 7000, env: { ...process.env, PATH: root },
  });
  const missing = run();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Mosquitto 2\.1/);
  writeFileSync(join(root, 'mosquitto_pub'), '#!/bin/sh\nprintf "private client detail\\n" >&2\nexit 3\n',
    { mode: 0o700 });
  const failed = run();
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, '');
  assert.equal(failed.stderr, 'Local MQTT publish failed\n');
});

test('streams only explicitly selected history, preserving input order and enforcing the count bound', (t) => {
  const root = fakeRoot(t);
  const first = fixture(root, 'first', { tvoc: '1' }, '2026-12-05T00:00:00.000Z');
  const second = fixture(root, 'second', { tvoc: '2' });
  fixture(root, 'unselected', { tvoc: '999' });
  const snapshots = [...sensorHistory([second, first])].map((line) => JSON.parse(line));
  assert.deepEqual(snapshots.map((snapshot) => snapshot.capturedAt), [capturedAt, '2026-12-05T00:00:00.000Z']);
  assert.throws(() => [...sensorHistory([])], /1 to 32 fixture roots/);
  assert.throws(() => [...sensorHistory(Array(33).fill(first))], /1 to 32 fixture roots/);
});

test('the CLI requires an explicit fixture root and writes fixture history to stdout', (t) => {
  const root = fakeRoot(t);
  const source = fixture(root, 'some fixture', { tvoc: '0' });
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 3000 });
  const absent = run('json');
  assert.notEqual(absent.status, 0);
  assert.equal(absent.stdout, '');
  assert.match(absent.stderr, /--fixture-root/);
  const result = run('history', '--fixture-root', source, '--fixture-root', source);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(result.stdout.trimEnd().split('\n').map((line) => JSON.parse(line).capturedAt),
    [capturedAt, capturedAt]);
});

async function startFixtureServer(t, source) {
  const child = spawn(process.execPath, [cli, 'serve', '--fixture-root', source, '--port', '0'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (line) => { stderr += line; });
  const output = createInterface({ input: child.stdout });
  t.after(async () => {
    child.kill('SIGTERM');
    await closed;
  });
  const announced = await Promise.race([
    once(output, 'line').then(([line]) => line),
    closed.then(() => { throw new Error('Fixture server exited: ' + stderr); }),
  ]);
  const address = new URL(announced);
  assert.equal(address.protocol, 'http:');
  assert.equal(address.hostname, '127.0.0.1');
  assert.notEqual(address.port, '0');
  return address;
}

test('the fixture server serves the sensor contract and a Prometheus scrape over IPv4 loopback', async (t) => {
  const source = fixture(fakeRoot(t), 'snapshot', { pm25: '0', light: 'invalid' });
  const address = await startFixtureServer(t, source);
  const sensors = await fetch(new URL('/api/v1/sensors', address));
  assert.equal(sensors.status, 200);
  assert.equal(sensors.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(sensors.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await sensors.json(), loadSensorFixture(source));

  const initial = await fetch(new URL('/metrics', address));
  assert.equal(initial.status, 200);
  assert.equal(initial.headers.get('content-type'), 'text/plain; version=0.0.4; charset=utf-8');
  assert.equal(await initial.text(), sensorPrometheus(source));

  writeFileSync(join(source, 'readings', 'pm25'), '1.25');
  const updated = await fetch(new URL('/metrics', address));
  assert.match(await updated.text(), /^airm_bridge_fixture_sensor_raw\{sensor="pm25"\} 1\.25$/m);
});

test('the fixture server rejects other hosts, methods, and paths and reports invalid snapshots', async (t) => {
  const source = fixture(fakeRoot(t), 'snapshot');
  const address = await startFixtureServer(t, source);
  await new Promise((resolve, reject) => {
    const attempt = request(new URL('/metrics', address), { headers: { Host: 'other.example.test' } },
      (response) => {
        response.resume();
        response.once('end', () => {
          try {
            assert.equal(response.statusCode, 421);
            resolve();
          } catch (error) {
            reject(error);
          }
        });
      });
    attempt.once('error', reject);
    attempt.end();
  });

  const wrongMethod = await fetch(new URL('/metrics', address), { method: 'POST' });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'GET');
  await wrongMethod.text();

  for (const path of ['/health', '/metrics?host=example.test', '/api/v1/sensors/']) {
    const outside = await fetch(new URL(path, address));
    assert.equal(outside.status, 404);
    await outside.text();
  }

  writeFileSync(join(source, 'snapshot.json'), 'private-invalid-marker');
  const invalid = await fetch(new URL('/api/v1/sensors', address));
  assert.equal(invalid.status, 503);
  assert.deepEqual(await invalid.json(), { error: 'Synthetic sensor fixture unavailable' });
});

test('the fixture server requires a valid synthetic root and a valid port before listening', (t) => {
  const source = fixture(fakeRoot(t), 'snapshot');
  for (const args of [
    ['serve', '--fixture-root', source, '--port', '65536'],
    ['serve', '--fixture-root', source, '--port', '1e3'],
    ['serve', '--fixture-root', join(source, 'readings'), '--port', '0'],
    ['json', '--fixture-root', source, '--port', '0'],
  ]) {
    const failed = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 3000 });
    assert.equal(failed.status, 1, failed.stderr);
    assert.equal(failed.stdout, '');
  }
});
