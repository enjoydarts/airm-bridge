import { constants, closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { join, resolve } from 'node:path';

const sensorNames = [
  'temperature', 'humidity', 'co2', 'pm25', 'pm10', 'tvoc', 'etvoc', 'noise', 'pmv', 'light', 'battery',
] as const;
const fixtureFormat = 'airm-bridge-synthetic-sensors-v1';
const maxMetadataBytes = 512;
const maxReadingBytes = 64;
const maxHistorySnapshots = 32;
const maxMqttPayloadBytes = 4096;
const rawMetric = 'airm_bridge_fixture_sensor_raw';

type SensorName = typeof sensorNames[number];

type SensorReading = { readonly name: SensorName; readonly unit: null } & (
  { readonly status: 'ok'; readonly value: number } |
  { readonly status: 'missing' | 'invalid'; readonly value: null }
);

export interface SensorSnapshot {
  readonly source: 'synthetic-fixture';
  readonly capturedAt: string;
  readonly readings: readonly SensorReading[];
}

export interface SensorMqttMessage {
  readonly topic: 'airm-bridge/fixtures/sensors/v1';
  readonly qos: 0;
  readonly retain: false;
  readonly payload: string;
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function requireDirectory(path: string, errorMessage: string): void {
  try {
    if (lstatSync(path).isDirectory()) return;
  } catch {
    throw new Error(errorMessage);
  }
  throw new Error(errorMessage);
}

function readBoundedFile(path: string, maxBytes: number): string {
  const expected = lstatSync(path);
  if (!expected.isFile() || expected.nlink !== 1 || expected.size > maxBytes) {
    throw new Error('Invalid fixture file');
  }
  const handle = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = fstatSync(handle);
    if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino ||
        actual.nlink !== 1 || actual.size > maxBytes) {
      throw new Error('Invalid fixture file');
    }
    const buffer = Buffer.alloc(maxBytes + 1);
    let count = 0;
    while (count < buffer.length) {
      const bytesRead = readSync(handle, buffer, count, buffer.length - count, null);
      if (bytesRead === 0) return buffer.toString('utf8', 0, count);
      count += bytesRead;
    }
    throw new Error('Fixture file exceeds size limit');
  } finally {
    closeSync(handle);
  }
}

function fixtureTimestamp(path: string): string {
  const invalidMetadata = 'Invalid synthetic fixture metadata';
  let metadata: unknown;
  try {
    metadata = JSON.parse(readBoundedFile(path, maxMetadataBytes));
  } catch {
    throw new Error(invalidMetadata);
  }
  if (typeof metadata !== 'object' || metadata === null || Object.keys(metadata).length !== 2 ||
      !('format' in metadata) || metadata.format !== fixtureFormat ||
      !('capturedAt' in metadata) || typeof metadata.capturedAt !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(metadata.capturedAt)) {
    throw new Error(invalidMetadata);
  }
  const instant = new Date(metadata.capturedAt);
  if (!Number.isFinite(instant.getTime()) || instant.toISOString() !== metadata.capturedAt) {
    throw new Error(invalidMetadata);
  }
  return metadata.capturedAt;
}

function readSensor(readingsDirectory: string, name: SensorName): SensorReading {
  let decimal: string;
  try {
    decimal = readBoundedFile(join(readingsDirectory, name), maxReadingBytes)
      .replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
  } catch (error) {
    return { name, unit: null, status: isMissing(error) ? 'missing' : 'invalid', value: null };
  }
  if (!/^[+-]?(?:\d{1,12}(?:\.\d{1,12})?|\.\d{1,12})$/.test(decimal)) {
    return { name, unit: null, status: 'invalid', value: null };
  }
  return { name, unit: null, status: 'ok', value: Number(decimal) };
}

export function loadSensorFixture(fixtureRoot: string): SensorSnapshot {
  if (fixtureRoot.length === 0 || resolve(fixtureRoot) === '/') {
    throw new Error('Invalid synthetic fixture root');
  }
  const root = resolve(fixtureRoot);
  requireDirectory(root, 'Invalid synthetic fixture root');
  const capturedAt = fixtureTimestamp(join(root, 'snapshot.json'));
  const readingsDirectory = join(root, 'readings');
  requireDirectory(readingsDirectory, 'Invalid synthetic fixture readings directory');
  return {
    source: 'synthetic-fixture',
    capturedAt,
    readings: sensorNames.map((name) => readSensor(readingsDirectory, name)),
  };
}

export function sensorJson(fixtureRoot: string): string {
  return JSON.stringify(loadSensorFixture(fixtureRoot));
}

export function sensorPrometheus(fixtureRoot: string): string {
  const snapshot = loadSensorFixture(fixtureRoot);
  const lines = [
    `# HELP ${rawMetric} Raw numeric value from a synthetic sensor fixture.`,
    `# TYPE ${rawMetric} gauge`,
  ];
  for (const reading of snapshot.readings) {
    if (reading.status === 'ok') lines.push(`${rawMetric}{sensor="${reading.name}"} ${reading.value}`);
  }
  return lines.join('\n') + '\n';
}

export function sensorMqttMessage(fixtureRoot: string): SensorMqttMessage {
  const payload = sensorJson(fixtureRoot);
  if (Buffer.byteLength(payload) > maxMqttPayloadBytes) throw new Error('MQTT fixture payload exceeds size limit');
  return { topic: 'airm-bridge/fixtures/sensors/v1', qos: 0, retain: false, payload };
}

export function* sensorHistory(fixtureRoots: readonly string[]): Generator<string> {
  if (fixtureRoots.length === 0 || fixtureRoots.length > maxHistorySnapshots) {
    throw new Error(`History requires 1 to ${maxHistorySnapshots} fixture roots`);
  }
  for (const root of fixtureRoots.slice()) yield sensorJson(root) + '\n';
}
