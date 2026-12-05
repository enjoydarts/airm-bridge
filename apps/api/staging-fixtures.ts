import { fixtureSet } from '@airm-bridge/contracts';
import { stagingFixtureOrigin, stagingFixtureWindow } from '../../deployment/staging-fixtures.ts';
import locate from '../../fixtures/synthetic/locate.json' with { type: 'json' };
import searchCity from '../../fixtures/synthetic/search-city.json' with { type: 'json' };
import weatherNow from '../../fixtures/synthetic/weather-now.json' with { type: 'json' };
import hourlyWeather from '../../fixtures/synthetic/hourly-weather.json' with { type: 'json' };
import dailyWeather from '../../fixtures/synthetic/daily-weather.json' with { type: 'json' };
import hourlyAqiUs from '../../fixtures/synthetic/hourly-aqi-us.json' with { type: 'json' };
import dailyAqiUs from '../../fixtures/synthetic/daily-aqi-us.json' with { type: 'json' };
import { buildDisplayFixtures } from './display-fixtures.ts';
import { fixtureError, serveFixtureRequest } from './worker.ts';

type FixtureStagingBindings = {
  FIXTURE_ORIGIN?: string;
  FIXTURE_STARTED_AT?: string;
  FIXTURE_EXPIRES_AT?: string;
  FIXTURE_TOKEN_SHA256?: string;
};

const publicFixtures = fixtureSet.parse({ locate, searchCity, weatherNow, hourlyWeather, dailyWeather, hourlyAqiUs, dailyAqiUs });

export function createStagingFixtureHandler(now = Date.now) {
  return (request: Request, env: FixtureStagingBindings): Response => {
    const configuredOrigin = env.FIXTURE_ORIGIN;
    if (!stagingFixtureOrigin(configuredOrigin)) return fixtureError('config');
    if (new URL(request.url).origin !== configuredOrigin) return fixtureError('route');

    const startedAt = env.FIXTURE_STARTED_AT;
    const window = stagingFixtureWindow(startedAt, env.FIXTURE_EXPIRES_AT);
    const time = now();
    if (!startedAt || !window || !Number.isFinite(time) || time < window.start || time >= window.end) {
      return fixtureError('config');
    }

    return serveFixtureRequest(request, env.FIXTURE_TOKEN_SHA256, () => buildDisplayFixtures(publicFixtures, startedAt));
  };
}

export default { fetch: createStagingFixtureHandler() };
