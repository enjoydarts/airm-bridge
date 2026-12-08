type Environment = Record<string, string | undefined>;
type Role = 'web' | 'device';
type Stage = 'local' | 'staging' | 'production';

const d1Pattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const kvPattern = /^[0-9a-f]{32}$/u;
const ratePattern = /^[1-9][0-9]{0,14}$/u;
const workersOrigin = /^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/u;
const previewLocationId = /^[A-Za-z0-9_-]{1,128}$/u;
const previewStation = /^[^\p{Cc}\uFFFD]{1,128}$/u;
const bareHttpsOrigin = /^https:\/\/[^/?#\s]+$/u;
const timezoneName = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/u;

function need(env: Environment, name: string, format: RegExp, expected = 'a valid value') {
  const value = env[name];
  if (!value || !format.test(value)) throw new Error(`Set ${name} to ${expected} for this deployment target.`);
  return value;
}

function selectedMode(mode: string | undefined): [Stage, Role] {
  if (!mode || ['local', 'development', 'production'].includes(mode)) return ['local', 'web'];
  const [stage, role] = mode.split('-');
  if ((stage !== 'local' && stage !== 'staging' && stage !== 'production')
      || (role !== 'web' && role !== 'device') || mode !== stage + '-' + role) {
    throw new Error('Select local-web, local-device, staging-web, staging-device, production-web, or production-device.');
  }
  return [stage, role];
}

function vistinkLocationTarget(stage: Stage, role: Role, env: Environment) {
  const prefix = `AIRMBRIDGE_VISTINK_LOCATION_${stage.toUpperCase()}`;
  if (stage === 'local' || role !== 'web' || env[prefix] !== 'true') return null;

  const origin = need(env, `${prefix}_ORIGIN`, bareHttpsOrigin, 'a bare HTTPS origin');
  const parsedOrigin = URL.canParse(origin) ? new URL(origin) : null;
  if (parsedOrigin?.origin !== origin || parsedOrigin.port) {
    throw new Error(`Set ${prefix}_ORIGIN to a bare HTTPS origin on the default port.`);
  }
  const deviceId = need(env, `${prefix}_DEVICE_ID`, previewLocationId, 'an AirM-Bridge device ID');
  const timezone = need(env, `${prefix}_TIMEZONE`, timezoneName, 'an IANA timezone');
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone });
  } catch {
    throw new Error(`Set ${prefix}_TIMEZONE to an IANA timezone.`);
  }
  return { origin, deviceId, timezone };
}

export function cloudflareTarget(mode: string | undefined, env: Environment) {
  const [stage, role] = selectedMode(mode);
  const stageKey = stage.toUpperCase();
  const siteName = 'airm-bridge-web-' + stage;
  const webService = 'airm-bridge-management-' + stage;
  const deviceName = 'airm-bridge-device-' + stage;
  const productionHost = role === 'web' ? 'airm-bridge.com' : 'api.airm-bridge.com';
  const originFor = (originRole: Role) => {
    const hostname = originRole === 'web' ? 'airm-bridge' : 'api.airm-bridge';
    if (stage === 'production') return `https://${hostname}.com`;
    if (stage === 'local') return `https://${hostname}.localhost`;
    const selected = need(env, `AIRMBRIDGE_STAGING_${originRole.toUpperCase()}_ORIGIN`,
      workersOrigin, 'an HTTPS workers.dev origin');
    if (!selected.startsWith(`https://${originRole === 'web' ? siteName : deviceName}.`)) {
      throw new Error('Use the workers.dev hostname that matches the selected staging Worker.');
    }
    return selected;
  };
  const origin = originFor(role);
  const otherRole = role === 'web' ? 'device' : 'web';
  const pairedOrigin = stage === 'staging' && env[`AIRMBRIDGE_STAGING_${otherRole.toUpperCase()}_ORIGIN`] === undefined
    ? null : originFor(otherRole);
  const d1Id = stage === 'local' ? '00000000-0000-4000-8000-000000000001'
    : need(env, `AIRMBRIDGE_${stageKey}_D1_ID`, d1Pattern);
  const kvId = stage === 'local' ? '00000000000000000000000000000001'
    : need(env, `AIRMBRIDGE_${stageKey}_KV_ID`, kvPattern);
  const namespace = stage === 'local' ? '1001' : need(env, `AIRMBRIDGE_${stageKey}_RATE_NAMESPACE`, ratePattern);

  if (stage !== 'local') {
    const other = stage === 'production' ? 'STAGING' : 'PRODUCTION';
    if (d1Id === env[`AIRMBRIDGE_${other}_D1_ID`]) throw new Error('Use separate D1 databases for staging and production.');
    if (kvId === env[`AIRMBRIDGE_${other}_KV_ID`]) throw new Error('Use separate KV namespaces for staging and production.');
    const otherNamespace = env[`AIRMBRIDGE_${other}_RATE_NAMESPACE`];
    if (otherNamespace && Math.abs(Number(namespace) - Number(otherNamespace)) <= 1) {
      throw new Error('Use separate rate-limit namespaces for staging and production.');
    }
  }

  const domains = stage === 'production' && env.AIRMBRIDGE_ATTACH_DOMAINS === 'true'
    ? [productionHost] : [];
  const epdLocationKey = 'AIRMBRIDGE_HK_EPD_PREVIEW_LOCATION_ID';
  const epdStationKey = 'AIRMBRIDGE_HK_EPD_PREVIEW_STATION';
  const hongKongEpdPreview = role === 'web' && stage !== 'production' &&
    (env[epdLocationKey] !== undefined || env[epdStationKey] !== undefined)
    ? { locationId: need(env, epdLocationKey, previewLocationId), station: need(env, epdStationKey, previewStation) }
    : null;
  return {
    stage,
    role,
    origin,
    pairedOrigin,
    domains,
    workersDev: stage === 'staging' && role === 'device',
    siteName,
    webService,
    workerName: role === 'web' ? webService : deviceName,
    d1Id,
    kvId,
    rateNamespace: String(Number(namespace) + (role === 'device' ? 1 : 0)),
    openMeteo: env[`AIRMBRIDGE_OPEN_METEO_${stageKey}`] === 'true' ? 'true' : 'false',
    liveDevice: role === 'device' && env[`AIRMBRIDGE_DEVICE_LIVE_${stageKey}`] === 'true' ? 'true' : 'false',
    hongKongEpdPreview,
    vistinkLocation: vistinkLocationTarget(stage, role, env),
  };
}
