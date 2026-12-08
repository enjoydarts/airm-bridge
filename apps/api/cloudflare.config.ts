import { bindings, defineConfig, triggers } from 'cf/config';
import { cloudflareTarget } from '../../deployment/cloudflare-target.ts';
import { stagingFixtureTarget } from '../../deployment/staging-fixtures.ts';

export default defineConfig(({ mode, isPreview }) => {
  if (isPreview) throw new Error('Use the isolated staging target to preview AirM-Bridge.');
  const compatibilityDate = '2026-07-30';
  const compatibilityFlags = ['nodejs_compat'];
  const observability = { enabled: false, logs: { invocationLogs: false }, traces: { enabled: false } };

  if (mode === 'staging-fixtures') {
    const fixture = stagingFixtureTarget(process.env);
    return {
      worker: {
        name: fixture.workerName,
        entrypoint: './staging-fixtures.ts',
        compatibilityDate,
        compatibilityFlags,
        domains: [],
        workersDev: true,
        previewUrls: false,
        observability,
        env: {
          FIXTURE_ORIGIN: bindings.text(fixture.origin),
          FIXTURE_STARTED_AT: bindings.text(fixture.startedAt),
          FIXTURE_EXPIRES_AT: bindings.text(fixture.expiresAt),
          FIXTURE_TOKEN_SHA256: bindings.secret(),
        },
      },
    };
  }

  const target = cloudflareTarget(mode, process.env);

  return {
    worker: {
      name: target.workerName,
      entrypoint: './edge-worker.ts',
      compatibilityDate,
      compatibilityFlags,
      domains: target.role === 'device' ? target.domains : [],
      workersDev: target.workersDev,
      previewUrls: false,
      observability,
      ...(target.role === 'web' ? {
        triggers: target.vistinkLocation ? [triggers.scheduled({ schedule: '*/5 * * * *' })] : [],
      } : {}),
      env: {
        MODE: bindings.text(target.role),
        ORIGIN: bindings.text(target.origin),
        OPEN_METEO_ENABLED: bindings.text(target.openMeteo),
        DEVICE_LIVE_ENABLED: bindings.text(target.liveDevice),
        DB: bindings.d1({ id: target.d1Id }),
        PROVIDER_CACHE: bindings.kv({ id: target.kvId }),
        ACCESS_RATE_LIMIT: bindings.rateLimit({ namespace: target.rateNamespace, simple: { limit: 30, period: 60 } }),
        ...(target.role === 'web' ? {
          ADMIN_OWNER_ID: bindings.secret(),
          ADMIN_LOGIN_SHA256: bindings.secret(),
          ADMIN_SESSION_KEY_HEX: bindings.secret(),
        } : {}),
        ...(target.pairedOrigin !== null && target.role === 'web' ? {
          MANAGEMENT_API_ORIGIN: bindings.text(target.pairedOrigin),
        } : {}),
        ...(target.pairedOrigin !== null && target.role === 'device' ? {
          MANAGEMENT_WEB_ORIGIN: bindings.text(target.pairedOrigin),
          MANAGEMENT_API: bindings.worker({ worker: target.webService }),
        } : {}),
        ...(target.vistinkLocation ? {
          VISTINK_LOCATION_ORIGIN: bindings.text(target.vistinkLocation.origin),
          VISTINK_LOCATION_DEVICE_ID: bindings.text(target.vistinkLocation.deviceId),
          VISTINK_LOCATION_TIMEZONE: bindings.text(target.vistinkLocation.timezone),
          VISTINK_LOCATION_READ_TOKEN: bindings.secret(),
          VISTINK_LOCATION_SYNC_TOKEN: bindings.secret(),
        } : {}),
        ...(target.hongKongEpdPreview ? {
          HK_EPD_PREVIEW_LOCATION_ID: bindings.text(target.hongKongEpdPreview.locationId),
          HK_EPD_PREVIEW_STATION: bindings.text(target.hongKongEpdPreview.station),
        } : {}),
      },
    },
  };
});
