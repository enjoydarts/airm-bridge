import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
