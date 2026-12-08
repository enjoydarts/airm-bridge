import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cloudflareTarget } from '../deployment/cloudflare-target.ts';

const staging = {
  AIRMBRIDGE_STAGING_D1_ID: '11111111-1111-4111-8111-111111111111',
  AIRMBRIDGE_STAGING_KV_ID: '1'.repeat(32),
  AIRMBRIDGE_STAGING_WEB_ORIGIN: 'https://airm-bridge-web-staging.example.workers.dev',
  AIRMBRIDGE_STAGING_DEVICE_ORIGIN: 'https://airm-bridge-device-staging.example.workers.dev',
  AIRMBRIDGE_STAGING_RATE_NAMESPACE: '1234501',
};
const production = {
  AIRMBRIDGE_PRODUCTION_D1_ID: '22222222-2222-4222-8222-222222222222',
  AIRMBRIDGE_PRODUCTION_KV_ID: '2'.repeat(32),
  AIRMBRIDGE_PRODUCTION_RATE_NAMESPACE: '1234503',
};

test('Vistink polling requires a complete opt-in on the selected management stage', () => {
  const optIn = {
    AIRMBRIDGE_VISTINK_LOCATION_STAGING: 'true',
    AIRMBRIDGE_VISTINK_LOCATION_STAGING_ORIGIN: 'https://vistink.example',
    AIRMBRIDGE_VISTINK_LOCATION_STAGING_DEVICE_ID: 'synthetic-device',
    AIRMBRIDGE_VISTINK_LOCATION_STAGING_TIMEZONE: 'Asia/Tokyo',
  };
  const env = { ...staging, ...production, ...optIn };
  assert.deepEqual(cloudflareTarget('staging-web', env).vistinkLocation, {
    origin: 'https://vistink.example',
    deviceId: 'synthetic-device',
    timezone: 'Asia/Tokyo',
  });
  for (const target of ['staging-device', 'production-web', 'production-device', 'local-web']) {
    assert.equal(cloudflareTarget(target, env).vistinkLocation, null);
  }
  assert.equal(cloudflareTarget('staging-web', staging).vistinkLocation, null);
  assert.throws(() => cloudflareTarget('staging-web', {
    ...env, AIRMBRIDGE_VISTINK_LOCATION_STAGING_ORIGIN: 'https://vistink.example/v1/location',
  }), /ORIGIN/u);
  assert.throws(() => cloudflareTarget('staging-web', {
    ...env, AIRMBRIDGE_VISTINK_LOCATION_STAGING_TIMEZONE: 'invalid/timezone',
  }), /TIMEZONE/u);
});

test('local target is safe to evaluate without Cloudflare settings', () => {
  const target = cloudflareTarget(undefined, {});
  assert.equal(target.stage, 'local');
  assert.equal(target.role, 'web');
  assert.equal(target.webService, 'airm-bridge-management-local');
  assert.deepEqual(target.domains, []);
  assert.equal(target.liveDevice, 'false');
  assert.equal(target.openMeteo, 'false');
});

test('pairs the canonical API and web origins only within the selected stage', () => {
  assert.equal(cloudflareTarget('production-web', production).pairedOrigin, 'https://api.airm-bridge.com');
  assert.equal(cloudflareTarget('production-device', production).pairedOrigin, 'https://airm-bridge.com');
  assert.equal(cloudflareTarget('local-web', {}).pairedOrigin, 'https://api.airm-bridge.localhost');
  assert.equal(cloudflareTarget('staging-web', staging).pairedOrigin, staging.AIRMBRIDGE_STAGING_DEVICE_ORIGIN);
  assert.equal(cloudflareTarget('staging-device', staging).pairedOrigin, staging.AIRMBRIDGE_STAGING_WEB_ORIGIN);
  assert.equal(cloudflareTarget('staging-device', { ...staging, AIRMBRIDGE_STAGING_WEB_ORIGIN: undefined }).pairedOrigin, null);
  assert.throws(() => cloudflareTarget('staging-web', {
    ...staging, AIRMBRIDGE_STAGING_DEVICE_ORIGIN: 'https://api.airm-bridge.com',
  }), /ORIGIN/u);
});

test('staging uses workers.dev origins and pinned non-production resources', () => {
  const target = cloudflareTarget('staging-device', staging);
  assert.equal(target.origin, staging.AIRMBRIDGE_STAGING_DEVICE_ORIGIN);
  assert.equal(target.d1Id, staging.AIRMBRIDGE_STAGING_D1_ID);
  assert.equal(target.kvId, staging.AIRMBRIDGE_STAGING_KV_ID);
  assert.equal(target.workerName, 'airm-bridge-device-staging');
  assert.deepEqual(target.domains, []);
  assert.equal(target.workersDev, true);
  assert.throws(() => cloudflareTarget('staging-device', {
    ...staging, AIRMBRIDGE_STAGING_DEVICE_ORIGIN: 'https://api.airm-bridge.com',
  }), /workers.dev/);
  assert.throws(() => cloudflareTarget('staging-device', {
    ...staging, AIRMBRIDGE_STAGING_DEVICE_ORIGIN: staging.AIRMBRIDGE_STAGING_WEB_ORIGIN,
  }), /matches the selected staging Worker/);
});

test('production domains and live device forecasts require separate explicit flags', () => {
  const disabled = cloudflareTarget('production-device', production);
  assert.equal(disabled.origin, 'https://api.airm-bridge.com');
  assert.equal(disabled.workersDev, false);
  assert.deepEqual(disabled.domains, []);
  const enabled = cloudflareTarget('production-device', {
    ...staging, ...production,
    AIRMBRIDGE_ATTACH_DOMAINS: 'true',
    AIRMBRIDGE_OPEN_METEO_PRODUCTION: 'true',
    AIRMBRIDGE_DEVICE_LIVE_PRODUCTION: 'true',
  });
  assert.deepEqual(enabled.domains, ['api.airm-bridge.com']);
  assert.equal(enabled.openMeteo, 'true');
  assert.equal(enabled.liveDevice, 'true');
  assert.notEqual(enabled.d1Id, staging.AIRMBRIDGE_STAGING_D1_ID);
  assert.throws(() => cloudflareTarget('production-device', {
    ...staging, ...production, AIRMBRIDGE_PRODUCTION_D1_ID: staging.AIRMBRIDGE_STAGING_D1_ID,
  }), /separate D1/);
});

test('EPD preview binds both station and location only on local or staging management Workers', () => {
  const pairing = {
    AIRMBRIDGE_HK_EPD_PREVIEW_LOCATION_ID: 'location-example',
    AIRMBRIDGE_HK_EPD_PREVIEW_STATION: 'Central/Western',
  };
  const expected = { locationId: 'location-example', station: 'Central/Western' };
  assert.deepEqual(cloudflareTarget('staging-web', { ...staging, ...pairing }).hongKongEpdPreview, expected);
  assert.deepEqual(cloudflareTarget('local-web', pairing).hongKongEpdPreview, expected);
  assert.equal(cloudflareTarget('staging-device', { ...staging, ...pairing }).hongKongEpdPreview, null);
  assert.equal(cloudflareTarget('production-web', { ...production, ...pairing }).hongKongEpdPreview, null);
  assert.throws(() => cloudflareTarget('local-web', {
    AIRMBRIDGE_HK_EPD_PREVIEW_STATION: pairing.AIRMBRIDGE_HK_EPD_PREVIEW_STATION,
  }), /AIRMBRIDGE_HK_EPD_PREVIEW_LOCATION_ID/u);
});
