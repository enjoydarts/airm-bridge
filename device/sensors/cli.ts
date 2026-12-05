import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { sensorHistory, sensorJson, sensorMqttMessage, sensorPrometheus } from './export.ts';

const usage = 'Usage: node device/sensors/cli.ts {json|prometheus|mqtt|history} --fixture-root DIR';

async function run(): Promise<void> {
  let parsed;
  try {
    parsed = parseArgs({
      options: { 'fixture-root': { type: 'string', multiple: true } },
      allowPositionals: true,
    });
  } catch {
    throw new Error(usage);
  }
  const [format] = parsed.positionals;
  const roots = parsed.values['fixture-root'] ?? [];
  const root = roots[0];
  if (parsed.positionals.length !== 1 || !root || (format !== 'history' && roots.length !== 1)) {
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
