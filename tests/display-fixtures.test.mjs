import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildDisplayFixtures } from '../apps/api/display-fixtures.mjs';
import { loadFixtures } from '../apps/api/runtime.mjs';

const fixtures = await loadFixtures(fileURLToPath(new URL('../fixtures/synthetic/', import.meta.url)));

test('rebases all synthetic forecast labels and epochs around an explicit UTC hour', () => {
  const original = structuredClone(fixtures);
  const result = buildDisplayFixtures(fixtures, '2027-01-01T08:43:12+09:00');
  const hour = Date.parse('2026-12-31T23:00:00Z') / 1000;
  const midnight = Date.parse('2026-12-31T00:00:00Z') / 1000;

  assert.equal(result.weatherNow.data.weather.pub_time, hour);
  assert.equal(result.weatherNow.data.weather.temperature, fixtures.weatherNow.data.weather.temperature);
  assert.equal(result.hourlyWeather.data[0].timestamp, hour);
  assert.equal(result.hourlyWeather.data[0].datetime, '2026-12-31 23:00');
  const next = result.hourlyWeather.data[1];
  assert.equal(next.datetime, '2027-01-01 00:00');
  assert.equal(next.date, next.datetime);
  assert.equal(next.skycon.date, next.datetime);
  assert.equal(next.temperature.timestamp, hour + 3600);
  assert.equal(next.temperature.datetime, next.datetime);
  assert.equal(next.humidity.timestamp, next.temperature.timestamp);
  assert.equal(next.humidity.datetime, next.datetime);
  assert.equal(result.hourlyWeather.data.length, 24);

  const firstDay = result.dailyWeather.data[0];
  assert.equal(firstDay.date, '2026-12-31');
  assert.equal(firstDay.timestamp, midnight);
  assert.equal(firstDay.skycon.datetime, firstDay.date);
  assert.equal(firstDay.temperature.date, firstDay.date);
  assert.equal(firstDay.temperature.timestamp, midnight);
  assert.equal(firstDay.humidity.date, firstDay.date);
  assert.equal(firstDay.humidity.timestamp, midnight);
  assert.equal(result.dailyWeather.data[1].date, '2027-01-01');
  assert.equal(result.dailyWeather.data.length, 15);

  assert.equal(result.hourlyAqiUs.data[0].timestamp, hour);
  assert.equal(result.hourlyAqiUs.data[0].date, result.hourlyAqiUs.data[0].datetime);
  assert.equal(result.hourlyAqiUs.data[0].value, fixtures.hourlyAqiUs.data[0].value);
  assert.equal(result.dailyAqiUs.data[0].date, firstDay.date);
  assert.equal(result.dailyAqiUs.data[0].timestamp, midnight);
  assert.equal(result.dailyAqiUs.data[0].min, fixtures.dailyAqiUs.data[0].min);
  assert.deepEqual(result.locate, original.locate);
  assert.deepEqual(result.searchCity, original.searchCity);
  assert.deepEqual(fixtures, original);
});

test('uses the injected clock for current display mode and rejects ambiguous wall times', () => {
  const clock = () => Date.parse('2028-02-29T14:12:00Z');
  const result = buildDisplayFixtures(fixtures, 'now', clock);
  assert.equal(result.hourlyWeather.data[0].datetime, '2028-02-29 14:00');
  assert.equal(result.dailyWeather.data[1].date, '2028-03-01');
  for (const value of ['2028-02-29', '2028-02-29T14:12:00', 'tomorrow', '2028-02-30T14:12:00Z']) {
    assert.throws(() => buildDisplayFixtures(fixtures, value), /ISO 8601/);
  }
});
