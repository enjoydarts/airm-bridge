import assert from 'node:assert/strict';
import test from 'node:test';
import {
  calculateChinaAqi, calculateChinaAqiReport, calculateDailyChinaAqiFromHourlyMeans,
  calculateDailyChinaAqiReportFromHourlyMeans,
} from '../packages/providers/index.ts';

const clean = { so2: 0, no2: 0, co: 0, o3: 0, pm10: 0, pm2_5: 0 };

test('HJ 633–2026 uses period-specific pollutant breakpoints', () => {
  for (const [pollutant, hourly, daily] of [
    ['so2', 500, 150], ['no2', 200, 80], ['co', 10_000, 4_000],
    ['o3', 200, 160], ['pm10', 120, 120], ['pm2_5', 60, 60],
  ]) {
    assert.equal(calculateChinaAqi('hourly', { ...clean, [pollutant]: hourly }), 100, `${pollutant} hourly`);
    assert.equal(calculateChinaAqi('daily', { ...clean, [pollutant]: daily }), 100, `${pollutant} daily`);
  }
  assert.equal(calculateChinaAqi('daily', { ...clean, so2: 500 }), 154);
  assert.equal(calculateChinaAqi('hourly', { ...clean, o3: 500 }), 225);
  assert.equal(calculateChinaAqi('daily', { ...clean, o3: 500 }), 244);
  assert.equal(calculateChinaAqi('hourly', { ...clean, pm2_5: 35 }), 50);
});

test('concentrations round to the nearest even tie and fractional indices round up', () => {
  assert.equal(calculateChinaAqi('hourly', { ...clean, pm2_5: 34.5 }), 49);
  assert.equal(calculateChinaAqi('hourly', { ...clean, pm2_5: 35.5 }), 52);
  assert.equal(calculateChinaAqi('hourly', { ...clean, co: 4_850 }), 48);
  assert.equal(calculateChinaAqi('hourly', { ...clean, co: 4_850.01 }), 49);
  assert.equal(calculateChinaAqi('hourly', { ...clean, co: 4_950 }), 50);
  assert.equal(calculateChinaAqi('hourly', { ...clean, no2: 201 }), 101);
});

test('the index takes the highest pollutant score within its published range', () => {
  assert.equal(calculateChinaAqi('hourly', clean), 1);
  assert.equal(calculateChinaAqi('hourly', { ...clean, so2: 900 }), 200);
  assert.equal(calculateChinaAqi('daily', { ...clean, o3: 900 }), 300);
  assert.equal(calculateChinaAqi('hourly', { ...clean, so2: 900, o3: 1_000, pm2_5: 250 }), 400);
  assert.equal(calculateChinaAqi('daily', { ...clean, pm2_5: Number.MAX_VALUE }), 500);
});

test('offline calculation requires a supported averaging period and six valid concentrations', () => {
  for (const value of [null, undefined, NaN, Infinity, -1, '75']) {
    assert.equal(calculateChinaAqi('hourly', { ...clean, pm2_5: 250, no2: value }), null);
  }
  assert.equal(calculateChinaAqi('instant', clean), null);
});

test('HJ 633–2026 reports an incomplete hourly or daily AQI only above 100', () => {
  for (const period of ['hourly', 'daily']) {
    const partial = { ...clean, co: null, pm2_5: 60 };
    assert.deepEqual(calculateChinaAqiReport(period, partial), { aqi: null, validPollutants: 5 });
    assert.deepEqual(calculateChinaAqiReport(period, { ...partial, pm2_5: 61 }), { aqi: 101, validPollutants: 5 });
    assert.deepEqual(calculateChinaAqiReport(period, { ...partial, pm2_5: 61, no2: -1 }), {
      aqi: 101, validPollutants: 4,
    });
    assert.deepEqual(calculateChinaAqiReport(period, { ...clean, pm2_5: 60 }), { aqi: 100, validPollutants: 6 });
  }
  const unavailable = { so2: null, no2: null, co: null, o3: null, pm10: null, pm2_5: null };
  assert.deepEqual(calculateChinaAqiReport('hourly', unavailable), { aqi: null, validPollutants: 0 });
  assert.equal(calculateChinaAqiReport('instant', clean), null);
});

test('daily reporting excludes invalid daily means and can publish a high AQI from the remaining pollutants', () => {
  const day = (pm2_5) => Array.from({ length: 24 }, (_, hour) => ({
    ...clean, pm2_5, co: hour < 5 ? null : 650, o3: hour < 6 ? null : 80,
  }));
  assert.deepEqual(calculateDailyChinaAqiReportFromHourlyMeans(day(60), 2), { aqi: null, validPollutants: 4 });
  assert.deepEqual(calculateDailyChinaAqiReportFromHourlyMeans(day(61), 2), { aqi: 101, validPollutants: 4 });
  assert.equal(calculateDailyChinaAqiFromHourlyMeans(day(61), 2), null);
  assert.equal(calculateDailyChinaAqiReportFromHourlyMeans(day(61).slice(1), 2), null);
  assert.equal(calculateDailyChinaAqiReportFromHourlyMeans(day(61), 3), null);
});

test('a natural day uses the maximum eight-hour ozone mean, including the midnight ending hour', () => {
  const hours = Array.from({ length: 24 }, (_, hour) => ({ ...clean, o3: hour < 16 ? 80 : 200 }));
  assert.equal(calculateDailyChinaAqiFromHourlyMeans(hours, 2), 137);

  const peaksAroundMidnight = Array.from({ length: 24 }, (_, hour) => ({
    ...clean, o3: hour < 4 || hour >= 20 ? 180 : 80,
  }));
  assert.equal(calculateDailyChinaAqiFromHourlyMeans(peaksAroundMidnight, 2), 75);
});

test('each daily mean requires twenty valid hours and averages only available concentrations', () => {
  for (const [pollutant, concentration] of [
    ['so2', 150], ['no2', 80], ['co', 4000], ['pm10', 120], ['pm2_5', 60],
  ]) {
    const hours = Array.from({ length: 24 }, (_, hour) => ({
      ...clean, [pollutant]: hour < 4 ? null : concentration,
    }));
    assert.equal(calculateDailyChinaAqiFromHourlyMeans(hours, 2), 100, pollutant);
    hours[4][pollutant] = NaN;
    assert.equal(calculateDailyChinaAqiFromHourlyMeans(hours, 2), null, pollutant);
  }
});

test('the daily ozone maximum requires fourteen windows with at least six valid hours each', () => {
  const day = (missing) => Array.from({ length: 24 }, (_, hour) => ({
    ...clean, o3: hour < missing ? null : 80,
  }));
  assert.equal(calculateDailyChinaAqiFromHourlyMeans(day(5), 2), 40);
  assert.equal(calculateDailyChinaAqiFromHourlyMeans(day(6), 2), null);

  const sixHoursInPeak = day(0).map((hour, index) => ({
    ...hour, o3: index < 16 ? 80 : index < 22 ? 200 : null,
  }));
  assert.equal(calculateDailyChinaAqiFromHourlyMeans(sixHoursInPeak, 2), 137);
});

test('fewer ozone windows require a rounded maximum above the applicable concentration limit', () => {
  const day = (o3) => Array.from({ length: 24 }, (_, hour) => ({ ...clean, o3: hour < 6 ? null : o3 }));
  assert.equal(calculateDailyChinaAqiFromHourlyMeans(day(100), 1), null);
  assert.equal(calculateDailyChinaAqiFromHourlyMeans(day(115), 1), 63);
  assert.equal(calculateDailyChinaAqiFromHourlyMeans(day(115), 2), null);
  assert.equal(calculateDailyChinaAqiFromHourlyMeans(day(160.5), 2), null);
  assert.equal(calculateDailyChinaAqiFromHourlyMeans(day(161), 2), 101);
});

test('a decimal ozone mean at the even tie stays at the limit despite binary summation drift', () => {
  const ozone = [160.4, 160.7, 159.6, 161, 162.1, 158.3, 157.5, 164.4];
  const hours = Array.from({ length: 24 }, (_, hour) => ({
    ...clean, o3: ozone[hour - 16] ?? null,
  }));
  assert.equal(calculateDailyChinaAqiFromHourlyMeans(hours, 2), null);
  hours[23].o3 = 164.40000000000003;
  assert.equal(calculateDailyChinaAqiFromHourlyMeans(hours, 2), 101);
});

test('the daily calculation requires a single 24-slot day and a supported area class', () => {
  const hours = Array.from({ length: 24 }, () => clean);
  assert.equal(calculateDailyChinaAqiFromHourlyMeans(hours.slice(1), 2), null);
  assert.equal(calculateDailyChinaAqiFromHourlyMeans([...hours, clean], 2), null);
  assert.equal(calculateDailyChinaAqiFromHourlyMeans(hours, 3), null);
  assert.equal(calculateDailyChinaAqiFromHourlyMeans(hours.map(() => null), 2), null);
  assert.equal(calculateDailyChinaAqiFromHourlyMeans(hours.map((hour, index) => index < 3 ? null : hour), 2), 1);
});
