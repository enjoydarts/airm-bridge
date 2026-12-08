# Cloudflare deployment

| Target | Public web | Management service | Device API |
| --- | --- | --- | --- |
| Local | `airm-bridge-web-local` | `airm-bridge-management-local` | `airm-bridge-device-local` |
| Staging | `airm-bridge-web-staging` on `workers.dev` | `airm-bridge-management-staging` | `airm-bridge-device-staging` on `workers.dev` |
| Production | `airm-bridge.com` | `airm-bridge-management-production` | `api.airm-bridge.com` |

The management service and device API share data within their selected environment. Staging and production each use their own D1 database, KV namespace, rate limits, owner identity and administrator credentials. KV stores allowlisted Open-Meteo forecast fields under hashed keys. Existing v1 keys for projected forecasts expire at their original TTL. D1 holds owner, device and location state.

The canonical production API host is `api.airm-bridge.com`. It serves `/daily/*` for devices and forwards allowlisted `/api/v1/*` management requests to the management Worker through a service binding. The SvelteKit Worker retains its allowlisted `/api/v1/*` proxy for local use and rollback during migration.

## Local verification

```sh
npm run test:web-worker
npm run cloudflare:check -w apps/api -- --mode local-web
npm run cloudflare:check -w apps/api -- --mode local-device
CLOUDFLARE_ENV=staging npm run build -w apps/web
npm run cloudflare:check -w apps/web
```

The first command starts both built Workers under local workerd with an in-memory D1 database and tests login, a secure cookie, and an authenticated write. The checks build and validate the upload packages without uploading. Vite selects the SvelteKit environment at build time, and its adapter supplies the generated Wrangler configuration.

## Staging setup

1. Identify the Cloudflare account and its active `workers.dev` subdomain. Provision a staging D1 database and provider KV namespace. Supply their identifiers through `AIRMBRIDGE_STAGING_D1_ID` and `AIRMBRIDGE_STAGING_KV_ID`. Set `AIRMBRIDGE_STAGING_RATE_NAMESPACE` to a unique positive namespace number. The device Worker uses the next number. Keep those numbers clear of production values.
2. Set `AIRMBRIDGE_STAGING_WEB_ORIGIN` to `https://airm-bridge-web-staging.<subdomain>.workers.dev` and `AIRMBRIDGE_STAGING_DEVICE_ORIGIN` to `https://airm-bridge-device-staging.<subdomain>.workers.dev`.
3. Apply the SQL in `apps/api/storage/migrations/` in order to the staging database before updating either API Worker. Migration `0002_location_response.sql` adds the location response revision to existing assignments with an initial value of `NULL`. Migration `0003_location_clear.sql` adds the revision floor and observation cutoff used after an assignment is cleared. Its trigger protects cleared state from older Workers that attempt to insert or upsert a stale location. Roll back to a Worker that understands those fields to keep location writes available after a clear. Set `ADMIN_OWNER_ID`, `ADMIN_LOGIN_SHA256`, and `ADMIN_SESSION_KEY_HEX` as management Worker secrets. Create separate random 32-byte hex values for the administrator login and signing key. `ADMIN_LOGIN_SHA256` is the lowercase SHA-256 hex digest of the printable login token. Keep the login token and signing key in a private secret store.
4. Build and verify the `staging-web` management target and `staging-device` API target with `npm run cloudflare:check -w apps/api -- --mode <target>`. Use `cf deploy --no-provision --mode <target>` from `apps/api` after verifying the target and bindings. For the management service, pass `--secrets-file` with a protected secrets file when establishing the first deployment.
5. Build the site with `CLOUDFLARE_ENV=staging npm run build -w apps/web` and deploy its generated output from `apps/web` with `npm exec -- wrangler deploy`. The browser should reach `/api/v1/health` through the site and receive HTTP 401 on `/api/v1/devices` without a session. Verify HTTPS, the no-store header and an authenticated device registration. Use synthetic data when testing staging.

Both live flags default to `false`. `AIRMBRIDGE_OPEN_METEO_STAGING` enables external forecasts and administrator lookup. `AIRMBRIDGE_DEVICE_LIVE_STAGING` also requires the provider flag and enables the device compatibility API. Confirm data terms and attribution before enabling the provider. [Open-Meteo terms](https://open-meteo.com/en/terms) · [Provider behavior](PROVIDER.md)

## Enable Vistink polling

Polling is off by default. Enable it on the management Worker for one stage at a time. Use synthetic locations and separate credentials in staging. The device Worker, site Worker, and time-limited fixture Worker do not receive the polling bindings.

1. Set `AIRMBRIDGE_VISTINK_LOCATION_STAGING=true` for `staging-web`, or `AIRMBRIDGE_VISTINK_LOCATION_PRODUCTION=true` for `production-web`. On the same prefix, set `_ORIGIN` to the bare HTTPS Vistink origin, `_DEVICE_ID` to the selected AirM-Bridge device owned by `ADMIN_OWNER_ID`, and `_TIMEZONE` to the IANA timezone for the saved location. For example, staging uses `AIRMBRIDGE_VISTINK_LOCATION_STAGING_ORIGIN` for the origin.
2. Set the management Worker secrets `VISTINK_LOCATION_READ_TOKEN` and `VISTINK_LOCATION_SYNC_TOKEN`. For the read bearer, generate 32 random bytes and encode them as 43 base64url characters without padding. For the sync token, use the selected AirM-Bridge device’s write-only token. On the live Vistink Worker, set `VISTINK_LOCATION_READ_TOKEN_SHA256` to the lowercase hexadecimal SHA-256 digest of the printable read bearer without a trailing newline. Vistink’s `GET /v1/location` returns the saved coordinates, nullable label, and UTC observation timestamp. Keep token values out of build variables, configuration files, and logs.
3. Validate with `npm run cloudflare:check -w apps/api -- --mode <target>`. When deploying the enabled management target, apply the configured five-minute schedule with the Worker. Confirm that only the selected device’s assignment updates after Vistink saves a new observation. To disable polling, remove the stage’s opt-in and apply the management config with the empty trigger list. [Cloudflare cron configuration](https://developers.cloudflare.com/workers/configuration/cron-triggers/)

## Time-limited fixture staging

Use `staging-fixtures` when a controlled device trial needs the seven synthetic responses over public HTTPS. This mode has its own Worker, `airm-bridge-fixtures-staging`, on `workers.dev` and uses the built-in public fixtures. It has no D1, KV, or upstream provider bindings. It uses a fixed UTC display instant and responses carry `Cache-Control: no-store`.

- Set `AIRMBRIDGE_STAGING_FIXTURES_ORIGIN` to `https://airm-bridge-fixtures-staging.<subdomain>.workers.dev`.
- Set `AIRMBRIDGE_FIXTURE_STARTED_AT` and `AIRMBRIDGE_FIXTURE_EXPIRES_AT` using UTC timestamps like `2026-12-06T15:58:12.000Z`. Choose a window of at most an hour. The start is inclusive, the expiry exclusive, and the response timestamps are anchored to the start.
- Generate a fresh hex token from 32 random bytes and set its lowercase SHA-256 digest as the Worker secret `FIXTURE_TOKEN_SHA256`. Compute the digest from the 64 printable token characters without a newline. Supply the independently generated token only as an HTTPS bearer.
- Validate the package with `npm run cloudflare:check -w apps/api -- --mode staging-fixtures`. Deploy from `apps/api` with `npm exec -- cf deploy --no-provision --mode staging-fixtures --secrets-file <protected-file>`. Keep Preview URLs disabled. Confirm that the correct token yields the synthetic response during the window and HTTP 503 after expiry. Disable the `workers.dev` endpoint when the trial ends.

The [independent Qt probe](DEVICE_LAB.md#standalone-staging-tls-probe) can verify a protected response. The [protected fixture suite](DEVICE_LAB.md#protected-staging-fixture-suite) exercises all seven responses through the standalone client's isolated reply library. Stock app integration is a separate device operation.

## Production gate

Use `production-web` and `production-device` for the API Workers, with separately provisioned production resources. API custom domain attachment also requires `AIRMBRIDGE_ATTACH_DOMAINS=true`. The `CLOUDFLARE_ENV=production` site build includes the web custom domain. Obtain individual approval for external custom domain or DNS changes and production deployment. The production provider and device flags use the `PRODUCTION` suffix.

For the canonical host rollout, deploy the management service first, then the API gateway, then the production site build. The gateway uses the existing `api.airm-bridge.com` custom domain. Before switching the site, verify credentialed requests from `https://airm-bridge.com`, rejected requests from other browser origins, and a successful device compatibility request. Administrators sign in again after the site switches because the session cookie belongs to the API hostname. Keep the previous site and API versions available for rollback.

Check the Open-Meteo binding on each active Worker. The management Worker uses it for the outdoor forecast preview and place search. The device Worker requires it together with the live device flag for `/daily/*`.

Verify server certificates with the device's stock trust store and Qt on the approved hardware. Check a valid certificate, rejection of an invalid certificate, fixture rendering, and recovery before enabling live device use. Build validation and localhost workerd tests cover the deployment package and local behavior.

The production device API has been verified over HTTPS with an authenticated, synchronized assignment. The check covered current temperature, US AQI, UV, 24 hourly forecasts, 15 daily forecasts, and a shared location revision across successful responses. Anonymous weather requests returned HTTP 401. Continuous operation on the stock application remains a separate device qualification.

[Cloudflare CLI projects](https://developers.cloudflare.com/cf/projects/) · [SvelteKit on Cloudflare](https://developers.cloudflare.com/workers/framework-guides/web-apps/sveltekit/) · [Vite environment selection](https://developers.cloudflare.com/workers/vite-plugin/reference/cloudflare-environments/)
