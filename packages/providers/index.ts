import type { FixtureSet, Metric } from '@airm-bridge/contracts';

export {
  calculateChinaAqi, calculateChinaAqiReport, calculateDailyChinaAqiFromHourlyMeans,
  calculateDailyChinaAqiReportFromHourlyMeans,
} from './china-aqi.ts';
export type { ChinaAqiConcentrations, ChinaAqiReport } from './china-aqi.ts';
export { createOpenMeteoProvider, OpenMeteoUnavailableError } from './open-meteo.ts';
export type {
  OpenMeteoAirQuality,
  OpenMeteoForecastPersistence,
  OpenMeteoLocation,
  OpenMeteoOptions,
  OpenMeteoPlace,
  OpenMeteoResult,
  OpenMeteoSkycon,
  OpenMeteoWeather,
  OpenMeteoWeatherReading,
} from './open-meteo.ts';

export function fixtureProvider(fixtures: FixtureSet) {
  return {
    locate: () => fixtures.locate,
    searchCity(name: string): FixtureSet['searchCity'] {
      const query = name.normalize('NFKC').toLowerCase();
      const device = fixtures.searchCity.data.device.filter((city) =>
        [city.name, city.name_cn, city.name_cn_tw, city.name_en].some((label) =>
          label.normalize('NFKC').toLowerCase().includes(query)),
      );
      return { ...fixtures.searchCity, data: { ...fixtures.searchCity.data, device } };
    },
    weatherNow: () => fixtures.weatherNow,
    hourly: (metric: Metric) => metric === 'weather' ? fixtures.hourlyWeather : fixtures.hourlyAqiUs,
    daily: (metric: Metric) => metric === 'weather' ? fixtures.dailyWeather : fixtures.dailyAqiUs,
  };
}
