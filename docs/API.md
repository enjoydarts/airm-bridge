# Fixture device API

The fixture Worker models the following observed success shapes. It requires an independently generated 256-bit fixture token represented as 64 lowercase hex characters. The local runner supplies its SHA-256 digest as a Worker binding. All responses use UTF-8 JSON and `Cache-Control: no-store`.

| GET path | Query | Success `data` |
| --- | --- | --- |
| `/daily/locate` | None | City |
| `/daily/searchCity` | `name` | Object with a `device` array of cities |
| `/daily/weatherNow` | `city_id` | City metadata and current weather |
| `/daily/hourlyForecasts` | `city_id`, `metric=weather` | Hourly weather array |
| `/daily/dailyForecasts` | `city_id`, `metric=weather` | Daily weather array |
| `/daily/hourlyForecasts` | `city_id`, `metric=aqi_us` | Hourly US AQI array |
| `/daily/dailyForecasts` | `city_id`, `metric=aqi_us` | Daily US AQI array |

Success responses use `{"code":0,"data":...}`. The [runtime schemas and inferred types](../packages/contracts/index.ts) describe the nested weather, AQI, and city shapes. The fixed provider returns forecast data for the `locate` city and filters the captured search list by name. Search-only city IDs can be returned without accompanying weather fixtures. A search with no matching name returns an empty `device` array.

The following `{code, desc}` errors define local behavior. Device handling of these codes and HTTP statuses remains a later verification step.

| HTTP status | Code | Condition |
| --- | --- | --- |
| 400 | 1004 | Invalid, extra, or duplicate query parameter or unsupported metric |
| 401 | 1003 | Missing or invalid fixture bearer token |
| 404 | 1001 | Unsupported path |
| 404 | 1005 | City lacks weather fixtures |
| 405 | 1002 | Unsupported method |
| 503 | 1006 | Fixture mode or its configuration unavailable |

The allowlist matches the canonical path exposed by the Fetch runtime. URL parsers may resolve dot segments before the Worker sees the path.

The local fixture provider keeps the supplied timestamps and values verbatim, including historical discrepancies between local display time and epoch. Counts and values describe the supplied data. China-style `metric=aqi` remains outside the supported metric set. The independent live [deployment targets](DEPLOYMENT.md) use D1 and the provider adapter.

To exercise display behavior near the current date, use `AIRMBRIDGE_FIXTURE_AT=now npm run dev` with the public synthetic set. An ISO 8601 timestamp with an explicit offset also works for repeatable tests. The runner adjusts the current and hourly response to the selected UTC hour and the daily response to UTC midnight. It takes a single snapshot at startup and preserves the synthetic values and forecast lengths. Run regular contract tests with the original fixture timestamps.

## Live synchronized locations

For a synchronized assignment, `/daily/locate` returns a stable `ab_<device ID>` and the latest saved label and coordinates. Current-weather and forecast requests accept any well-formed `city_id` for a device with a synchronized assignment, including a city ID the client saved earlier. The authenticated device's latest Vistink observation supplies the forecast location. The current-weather response echoes the requested ID for client compatibility. A subsequent `/daily/locate` response carries the updated label. The synchronization configuration supplies the timezone.

Successful live responses for synchronized assignments include `X-AirM-Location-Revision` on `/daily/locate`, `/daily/weatherNow`, and both hourly and daily forecasts for `weather` and `aqi_us`. The header contains the positive integer revision as a decimal string. Treat separate responses for the same authenticated device as belonging to one synchronized revision only when they all carry the same header value. Manual assignments omit the header.

Weather requests for devices without a synchronized assignment resolve `city_id` against locations owned by the authenticated owner.
