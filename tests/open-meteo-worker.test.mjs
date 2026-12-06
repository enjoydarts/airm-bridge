import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

test('Open-Meteo fetch reads successful responses and rejects redirects in workerd', async (t) => {
  const artifact = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
      contents: `
        import { createOpenMeteoProvider, OpenMeteoUnavailableError } from './packages/providers/index.ts';

        export default {
          async fetch(request) {
            const latitude = new URL(request.url).pathname === '/redirect' ? 36 : 35;
            const provider = createOpenMeteoProvider({ now: () => Date.UTC(2026, 11, 6) });
            try {
              return Response.json(await provider.getWeather({ latitude, longitude: 139, timezone: 'UTC' }));
            } catch (error) {
              if (!(error instanceof OpenMeteoUnavailableError)) throw error;
              return Response.json({ upstreamStatus: error.status }, { status: 502 });
            }
          },
        };
      `,
    },
    bundle: true,
    platform: 'neutral',
    format: 'esm',
    write: false,
  });
  const upstreamRequests = [];
  const runtime = new Miniflare({
    modules: true,
    script: artifact.outputFiles[0].text,
    host: '127.0.0.1',
    port: 0,
    cf: false,
    compatibilityDate: '2026-07-30',
    compatibilityFlags: ['nodejs_compat'],
    outboundService(request) {
      const url = new URL(request.url);
      const latitude = url.searchParams.get('latitude');
      upstreamRequests.push([url.origin + url.pathname, latitude]);
      if (url.origin !== 'https://api.open-meteo.com' || url.pathname !== '/v1/forecast') {
        return new Response(null, { status: 404 });
      }
      const forecast = {
        current: { time: 1796515200, temperature_2m: 12 },
        hourly: { time: [1796515200], temperature_2m: [12] },
      };
      return latitude === '36'
        ? Response.json(forecast, { status: 302, headers: { Location: 'https://redirect.example.invalid/forecast' } })
        : Response.json(forecast);
    },
  });
  t.after(() => runtime.dispose());

  const success = await runtime.dispatchFetch('https://worker.example.invalid/success');
  assert.equal(success.status, 200, JSON.stringify(upstreamRequests));
  const forecast = await success.json();
  assert.equal(forecast.freshness, 'fresh');
  assert.equal(forecast.data.current.temperature, 12);

  const redirect = await runtime.dispatchFetch('https://worker.example.invalid/redirect');
  assert.equal(redirect.status, 502);
  assert.deepEqual(await redirect.json(), { upstreamStatus: 302 });
  assert.deepEqual(upstreamRequests, [
    ['https://api.open-meteo.com/v1/forecast', '35'],
    ['https://api.open-meteo.com/v1/forecast', '36'],
  ]);
});
