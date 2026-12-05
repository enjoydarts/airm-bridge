import { spawnSync } from 'node:child_process';
import { devNull } from 'node:os';
import { sensorMqttMessage } from './export.ts';

export function publishSensorFixture(fixtureRoot: string, port: number): void {
  const { topic, qos, payload } = sensorMqttMessage(fixtureRoot);
  const result = spawnSync('mosquitto_pub', [
    '-o', devNull,
    '-h', '127.0.0.1',
    '-p', String(port),
    '-V', 'mqttv311',
    '-t', topic,
    '-q', String(qos),
    '-s',
  ], {
    input: payload,
    env: { PATH: process.env.PATH },
    stdio: ['pipe', 'ignore', 'ignore'],
    timeout: 5000,
    killSignal: 'SIGKILL',
  });

  const code = result.error && 'code' in result.error ? result.error.code : undefined;
  if (code === 'ENOENT') throw new Error('Install mosquitto_pub from Mosquitto 2.1 or newer');
  if (code === 'ETIMEDOUT') throw new Error('Local MQTT publish timed out');
  if (result.error || result.status !== 0) throw new Error('Local MQTT publish failed');
}
