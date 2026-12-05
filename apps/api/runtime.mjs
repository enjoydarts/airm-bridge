import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'fixture-miniflare';

const defaultFixtureDir = fileURLToPath(new URL('../../fixtures/synthetic/', import.meta.url));
const fileNames = {
  locate: 'locate.json',
  searchCity: 'search-city.json',
  weatherNow: 'weather-now.json',
  hourlyWeather: 'hourly-weather.json',
  dailyWeather: 'daily-weather.json',
  hourlyAqiUs: 'hourly-aqi-us.json',
  dailyAqiUs: 'daily-aqi-us.json',
};

export async function loadFixtures(directory = process.env.AIRMBRIDGE_FIXTURE_DIR ?? defaultFixtureDir) {
  return Object.fromEntries(await Promise.all(Object.entries(fileNames).map(async ([key, file]) => [
    key, JSON.parse(await readFile(resolve(directory, file), 'utf8')),
  ])));
}

export function createLocalWorker({ fixtures, digest, mode = 'local', port = 0, tls }) {
  return new Miniflare({
    modules: true,
    scriptPath: fileURLToPath(new URL('../../dist/worker.mjs', import.meta.url)),
    compatibilityDate: '2026-07-30',
    compatibilityFlags: ['nodejs_compat'],
    cf: false,
    outboundService: () => new Response(null, { status: 503 }),
    host: '127.0.0.1',
    port,
    httpsKeyPath: tls?.httpsKeyPath,
    httpsCertPath: tls?.httpsCertPath,
    bindings: {
      FIXTURE_MODE: mode,
      DEVICE_TOKEN_SHA256: digest,
      FIXTURE_DATA: fixtures,
    },
  });
}
