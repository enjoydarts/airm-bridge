import { bindings, defineConfig } from 'cf/config';
import { cloudflareTarget } from '../../deployment/cloudflare-target.ts';

export default defineConfig(({ mode, isPreview }) => {
  const target = cloudflareTarget(mode, process.env);
  if (isPreview) throw new Error('Use the isolated staging target to preview AirM-Bridge.');

  return {
    worker: {
      name: target.workerName,
      entrypoint: './edge-worker.ts',
      compatibilityDate: '2026-07-30',
      compatibilityFlags: ['nodejs_compat'],
      domains: target.role === 'device' ? target.domains : [],
      workersDev: target.workersDev,
      previewUrls: false,
      observability: { enabled: false, logs: { invocationLogs: false }, traces: { enabled: false } },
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
      },
    },
  };
});
