# Management API

The management handler runs on the web origin. It uses a server-side session verifier to determine the owner. D1 stores device and location records and the latest assigned location. Mutations from the browser require a matching Origin header. JSON request bodies are limited to 8 KiB. Responses use `Cache-Control: no-store`.

| Method and resource | Purpose |
| --- | --- |
| `GET /api/v1/health` | Service status |
| `POST, DELETE /api/v1/session` | Verify the independent admin login credential or clear the browser session |
| `GET, POST /api/v1/devices` | List owned devices or create an independently authenticated device |
| `PATCH, DELETE /api/v1/devices/:id` | Rename or revoke an owned device |
| `POST /api/v1/devices/:id/rotate-token` | Rotate the device credential |
| `POST, DELETE /api/v1/devices/:id/sync-token` | Issue, rotate, or revoke the write-only location sync credential |
| `GET /api/v1/devices/:id/preview` | Read an owned device, its assignment, and the available provider preview |
| `GET /api/v1/devices/:id/location` | Download the currently assigned location as owner-scoped JSON |
| `PUT /api/v1/devices/:id/location` | Assign an owned saved location or clear the assignment using the expected revision |
| `PUT /api/v1/devices/:id/location-sync` | Submit a recent observation using a separate sync bearer credential |
| `GET, POST /api/v1/locations` | List or save locations |
| `PATCH, DELETE /api/v1/locations/:id` | Update or delete an owned location |
| `GET /api/v1/locations/search?name=…` | Search forward geocoding results when enabled |

Device and sync credentials are issued in the corresponding create or rotate response. D1 stores credential hashes. A device starts at revision zero. Writes against an outdated revision return HTTP 409 with the current revision. A failed provider lookup leaves the owned assignment readable with an unavailable preview status.

Send `{"locationId":null,"expectedRevision":3}` to clear the reviewed assignment. A successful clear deletes the assigned snapshot and advances the revision. The response contains `assignment: null` and the resulting `revision`. A clear at the current revision of an already unassigned device is a no-op. Saved locations can still be managed from Locations. The device and sync credentials stay valid. A subsequent sync must use the current revision and an observation newer than the time of the clear and any observation it replaced. The device details screen revalidates the session and reads the current location fields, source, and observation time when downloading JSON. The export returns HTTP 404 when there is no accessible assignment.

The management preview includes `locationRevision` even when `assignment` is null. An assigned device also includes `assignment.lastServedRevision`. The field is `null` until the device API records a location response from `GET /daily/locate` with the current assignment and credential. The console shows that revision alongside the saved revision. Confirm receipt and rendering on the device display.

The sync endpoint accepts a label, latitude, longitude, IANA timezone, observed UTC time, and expected revision. A successful response contains the outcome and revision. The store accepts observations from the preceding 24 hours through five minutes in the future. Repeated identical observations are idempotent.

The Edge Worker serves one configured HTTPS origin. Mode `web` accepts the management API and sets a host-only Secure, HttpOnly, SameSite cookie for the configured owner after login. Mode `device` serves the device compatibility API with its separate bearer credentials. Both modes use D1 and a rate-limit binding. Optional KV stores provider forecast data under hashed cache keys.

The device compatibility path remains disabled until `DEVICE_LIVE_ENABLED` and `OPEN_METEO_ENABLED` are both explicitly true. Live responses represent unknown present conditions, China AQI, and road restrictions as unavailable. Test how the approved device renders these fields before enabling the live device API. Open-Meteo previews and forward geocoding require `OPEN_METEO_ENABLED`.

## Hong Kong EPD observation preview

For a `local-web` or `staging-web` management build, set both `AIRMBRIDGE_HK_EPD_PREVIEW_LOCATION_ID` to the ID of an owned saved location and `AIRMBRIDGE_HK_EPD_PREVIEW_STATION` to the exact English station name in the EPD feed. Manually assign that saved location to the device. After moving the saved location, verify that the station still represents it and update the pairing as needed. Signed-in requests to `GET /api/v1/devices/:id/preview` can then receive an hourly station observation in `preview.chinaAqi`. This setting is independent of `OPEN_METEO_ENABLED`. [EPD monitoring data](https://data.gov.hk/en-data/dataset/hk-epd-airteam-past24hr-pc-of-individual-air-quality-monitoring-stations)

`preview.chinaAqi` includes `station`, `observedAt` in UTC epoch seconds, `aqi`, `validPollutants`, `freshness`, `quality`, `attribution`, and `sourceUrl`. A report may contain `aqi: null` when observations are insufficient under the AQI reporting rule. A missing report leaves the field absent and preserves any available Open-Meteo preview. Production and device builds leave the EPD preview disabled. [Provider, reporting rules, and attribution](PROVIDER.md#hong-kong-epd-observation-preview)

## Share a Vistink location observation

Use the location, label, and observation time already collected by your Vistink shortcut. Add a second request to the shortcut so it can submit the observation to both services. Configure each HTTPS destination with its own location sync token.

| Field | Vistink request | AirM-Bridge request |
| --- | --- | --- |
| Method and path | `POST /v1/location` | `PUT /api/v1/devices/:id/location-sync` on the management origin |
| Coordinates | `latitude` and `longitude` rounded to three decimal places | The same numeric coordinates |
| Label | Optional `label` | Required `label`. Supply a label in the shortcut when sharing observations. |
| Observation time | `observed_at` with an ISO 8601 offset | The same instant in UTC as `observedAt` |
| Timezone | No separate field | The observation location's IANA `timezone` |
| Revision | Managed by Vistink using observation times | `expectedRevision` for the AirM-Bridge device |

Read `locationRevision` from `GET /api/v1/devices/:id/preview` using a signed-in management session. A new device starts at revision zero. Keep the AirM-Bridge revision from each successful response for the next observation. If delivery is uncertain, retry the same body with the same observation time and revision. On HTTP 409, review the current assignment before sending an update with a new revision so a shared observation cannot silently replace a manual change.

Vistink reports success with HTTP 204. AirM-Bridge reports success with HTTP 200 and a JSON body such as `{"status":"applied","revision":1}`. Check both responses separately.
