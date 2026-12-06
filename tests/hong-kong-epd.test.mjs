import assert from 'node:assert/strict';
import test from 'node:test';
import { createHongKongEpdProvider } from '@airm-bridge/providers/hong-kong-epd';

const now = Date.parse('2026-12-06T04:30:00Z');
const at = 'Sun, 06 Dec 2026 12:00:00 +0800';
const xmlResponse = (xml) => new Response(xml, { headers: { 'Content-Type': 'text/xml; charset=utf-8' } });
const feed = (...rows) => `<AQHI24HrPollutantConcentration>${rows.join('')}</AQHI24HrPollutantConcentration>`;
const row = (station, date = at, fields = {}) => `<PollutantConcentration>
  <StationName>${station}</StationName><DateTime>${date}</DateTime>${Object.entries({
    SO2: 151, NO2: 0, CO: 0, O3: 0, PM10: 0, 'PM2.5': 0, ...fields,
  }).map(([name, value]) => `<${name}>${value}</${name}>`).join('')}
  </PollutantConcentration>`;

test('uses the requested station and observation time, and applies the gas reference conversion', async () => {
  const provider = createHongKongEpdProvider({ now: () => now, fetch: async (url, init) => {
    assert.equal(String(url), 'https://www.aqhi.gov.hk/epd/ddata/html/out/24pc_Eng.xml');
    assert.equal(init.method, 'GET');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'manual');
    assert.deepEqual([...new Headers(init.headers)], [['accept', 'application/xml, text/xml']]);
    return xmlResponse(feed(row('Test station'), row('Other station', at, { 'PM2.5': 500 }),
      row('Test station', 'Sun, 06 Dec 2026 11:00:00 +0800', { 'PM2.5': 500 })));
  } });
  const result = await provider.getLatestReport('Test station');
  assert.equal(result.station, 'Test station');
  assert.equal(result.observedAt, Date.parse('2026-12-06T04:00:00Z') / 1000);
  assert.equal(result.aqi, 50);
  assert.equal(result.validPollutants, 6);
  assert.equal(result.quality, 'provisional');
  assert.equal(result.freshness, 'fresh');
  assert.match(result.attribution, /Environmental Protection Department.*DATA\.GOV\.HK/u);
  assert.equal(await provider.getLatestReport('Unknown station'), null);
});

test('rounds converted gas concentrations at the exact HJ 633 breakpoints', async () => {
  const provider = createHongKongEpdProvider({ now: () => now, fetch: async () => xmlResponse(feed(
    row('Ozone tie', at, { SO2: 0, O3: '745.375' }),
    row('Carbon monoxide tie', at, { SO2: 0, CO: '74537.5' }),
    row('Above ozone tie', at, { SO2: 0, O3: '745.37500000000001' }),
  )) });
  const readings = await Promise.all(['Ozone tie', 'Carbon monoxide tie', 'Above ozone tie']
    .map((station) => provider.getLatestReport(station)));
  assert.deepEqual(readings.map((reading) => reading?.aqi), [283, 244, 284]);
});

test('keeps missing values unavailable below the reporting cutoff and identifies stale observations', async () => {
  let time = now;
  let requests = 0;
  const provider = createHongKongEpdProvider({ now: () => time, fetch: async () => {
    requests++;
    return xmlResponse(feed(row('At threshold', at, { 'PM2.5': 60, CO: '-' }),
      row('Above threshold', at, { 'PM2.5': 61, CO: '-' })));
  } });
  assert.equal((await provider.getLatestReport('At threshold')).aqi, null);
  assert.equal((await provider.getLatestReport('Above threshold')).aqi, 101);
  assert.equal(requests, 1);
  time += 31 * 60 * 1000;
  const report = await provider.getLatestReport('Above threshold');
  assert.equal(report.validPollutants, 5);
  assert.equal(report.freshness, 'stale');
  assert.equal(requests, 2);
});

test('honors Retry-After without refreshing during an upstream rate limit', async () => {
  let time = now;
  let requests = 0;
  const provider = createHongKongEpdProvider({ now: () => time, fetch: async () => {
    requests++;
    return requests === 1
      ? new Response(null, { status: 429, headers: { 'Retry-After': '120' } })
      : xmlResponse(feed(row('Test station')));
  } });
  await assert.rejects(provider.getLatestReport('Test station'), /EPD observations unavailable/u);
  time += 119_999;
  await assert.rejects(provider.getLatestReport('Test station'), /EPD observations unavailable/u);
  assert.equal(requests, 1);
  time += 1;
  const report = await provider.getLatestReport('Test station');
  assert.equal(report.aqi, 50);
  assert.equal(requests, 2);
});

test('rejects oversized or malformed XML and duplicate station timestamps', async () => {
  for (const data of [
    '<!DOCTYPE AQHI24HrPollutantConcentration>' + feed(row('Test station')),
    feed(row('Test station'), row('Test station')),
    '<AQHI24HrPollutantConcentration><PollutantConcentration>',
    'x'.repeat(256 * 1024 + 1),
  ]) {
    const provider = createHongKongEpdProvider({ now: () => now, fetch: async () => xmlResponse(data) });
    await assert.rejects(provider.getLatestReport('Test station'), /EPD observations unavailable/u);
  }
});

test('rejects a redirect even when its body is a valid station report', async () => {
  const requests = [];
  const provider = createHongKongEpdProvider({ now: () => now, fetch: async (url, init) => {
    requests.push([String(url), init.redirect]);
    return new Response(feed(row('Test station')), {
      status: 302,
      headers: { 'Content-Type': 'text/xml', Location: 'https://example.invalid/redirect' },
    });
  } });
  await assert.rejects(provider.getLatestReport('Test station'), /EPD observations unavailable/u);
  assert.deepEqual(requests, [['https://www.aqhi.gov.hk/epd/ddata/html/out/24pc_Eng.xml', 'manual']]);
});

test('never selects a future observation or an invalid calendar date', async () => {
  const provider = createHongKongEpdProvider({ now: () => now, fetch: async () => xmlResponse(feed(
    row('Invalid date', 'Mon, 30 Nov 2026 25:00:00 +0800'),
    row('Future station', 'Sun, 06 Dec 2026 13:00:00 +0800'),
  )) });
  assert.equal(await provider.getLatestReport('Invalid date'), null);
  assert.equal(await provider.getLatestReport('Future station'), null);
});
