export const stagingFixtureWorkerName = 'airm-bridge-fixtures-staging';

const originPattern = /^https:\/\/airm-bridge-fixtures-staging\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev$/u;
const utcInstantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const maxWindowMs = 60 * 60 * 1000;

function utcInstant(value: string | undefined): number {
  if (!value || !utcInstantPattern.test(value)) return NaN;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value ? timestamp : NaN;
}

export function stagingFixtureOrigin(value: string | undefined): value is string {
  return typeof value === 'string' && originPattern.test(value);
}

export function stagingFixtureWindow(startedAt: string | undefined, expiresAt: string | undefined) {
  const start = utcInstant(startedAt);
  const end = utcInstant(expiresAt);
  if (!Number.isFinite(start) || start < 0 || !Number.isFinite(end) || end <= start || end - start > maxWindowMs) {
    return null;
  }
  return { start, end };
}

export function stagingFixtureTarget(env: Record<string, string | undefined>) {
  const origin = env.AIRMBRIDGE_STAGING_FIXTURES_ORIGIN;
  const startedAt = env.AIRMBRIDGE_FIXTURE_STARTED_AT;
  const expiresAt = env.AIRMBRIDGE_FIXTURE_EXPIRES_AT;
  if (!stagingFixtureOrigin(origin)) {
    throw new Error('AIRMBRIDGE_STAGING_FIXTURES_ORIGIN must name the dedicated fixture Worker on workers.dev.');
  }
  if (!startedAt || !expiresAt || !stagingFixtureWindow(startedAt, expiresAt)) {
    throw new Error('Set AIRMBRIDGE_FIXTURE_STARTED_AT and AIRMBRIDGE_FIXTURE_EXPIRES_AT to UTC ISO instants at most one hour apart.');
  }
  return { workerName: stagingFixtureWorkerName, origin, startedAt, expiresAt };
}
