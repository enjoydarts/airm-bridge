import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateChinaAqi } from '../packages/providers/index.ts';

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
