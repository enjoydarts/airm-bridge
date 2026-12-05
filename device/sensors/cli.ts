import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { sensorHistory, sensorJson, sensorMqttMessage, sensorPrometheus } from './export.ts';
import { serveSensorFixture } from './http.ts';

const usage = 'Usage: node device/sensors/cli.ts {json|prometheus|mqtt|history|serve} --fixture-root DIR [--port PORT for serve]';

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
  if (parsed.positionals.length !== 1 || !root || (format !== 'history' && roots.length !== 1) ||
      (format !== 'serve' && requestedPort !== undefined)) {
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
    case 'history':
      await pipeline(Readable.from(sensorHistory(roots), { objectMode: false }), process.stdout);
      break;
    case 'serve': {
      const rawPort = requestedPort ?? '9109';
      const port = Number(rawPort);
      if (!/^(0|[1-9][0-9]{0,4})$/.test(rawPort) || port > 65535) throw new Error(usage);
      process.stdout.write(await serveSensorFixture(root, port) + '\n');
      break;
    }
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
