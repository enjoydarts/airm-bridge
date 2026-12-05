import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { sensorHistory, sensorJson, sensorMqttMessage, sensorPrometheus } from './export.ts';
import { serveSensorFixture } from './http.ts';
import { publishSensorFixture } from './mqtt.ts';

const usage = 'Usage: node device/sensors/cli.ts {json|prometheus|mqtt|publish-mqtt|history|serve} --fixture-root DIR [--port PORT for serve or publish-mqtt]';

function readPort(value: string, minimum: number): number {
  const port = Number(value);
  if (!/^(0|[1-9][0-9]{0,4})$/.test(value) || port < minimum || port > 65535) throw new Error(usage);
  return port;
}

async function run(): Promise<void> {
  let parsed;
  try {
    parsed = parseArgs({
      options: { 'fixture-root': { type: 'string', multiple: true }, port: { type: 'string' } },
      allowPositionals: true,
    });
  } catch {
    throw new Error(usage);
  }
  const [format] = parsed.positionals;
  const roots = parsed.values['fixture-root'] ?? [];
  const root = roots[0];
  const requestedPort = parsed.values.port;
  const acceptsPort = format === 'serve' || format === 'publish-mqtt';
  if (parsed.positionals.length !== 1 || !root || (format !== 'history' && roots.length !== 1) ||
      (!acceptsPort && requestedPort !== undefined)) {
    throw new Error(usage);
  }
  switch (format) {
    case 'json':
      process.stdout.write(sensorJson(root) + '\n');
      break;
    case 'prometheus':
      process.stdout.write(sensorPrometheus(root));
      break;
    case 'mqtt':
      process.stdout.write(JSON.stringify(sensorMqttMessage(root)) + '\n');
      break;
    case 'publish-mqtt':
      publishSensorFixture(root, readPort(requestedPort ?? '1883', 1));
      break;
    case 'history':
      await pipeline(Readable.from(sensorHistory(roots), { objectMode: false }), process.stdout);
      break;
    case 'serve':
      process.stdout.write(await serveSensorFixture(root, readPort(requestedPort ?? '9109', 0)) + '\n');
      break;
    default:
      throw new Error(usage);
  }
}

try {
  await run();
} catch (error) {
  const message = error instanceof Error && !('code' in error) ? error.message : 'Unable to export synthetic fixtures';
  process.stderr.write(message + '\n');
  process.exitCode = 1;
}
