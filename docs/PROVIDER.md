# Open-Meteo provider

The provider retrieves weather and US AQI data with separate freshness windows. It uses UTC hourly input and groups samples by the requested IANA timezone. The hourly result contains up to 24 samples. Weather aggregates cover up to 15 local dates and AQI aggregates cover up to five. Daily coverage reports the number of available samples and the expected hours in the local day.

The provider represents unavailable readings or unknown weather codes as null. US AQI remains separate from other AQI standards. The provider supports forward geocoding. Timeouts and upstream failures have bounded retries, stale results are identified explicitly, and simultaneous fetches for the same cache key share work within a Worker isolate.

When the Edge Worker has a KV binding, it shares the original fetch time and allowlisted current and hourly forecast fields under v2 keys derived from a SHA-256 hash of the upstream forecast URL. The Worker projects those fields into hourly and daily results at read time using the requested IANA timezone. KV values contain timestamps and forecast fields for the requested metric. Geocoding uses the in-isolate cache. The default freshness windows remain 15 minutes for weather and 30 minutes for US AQI. After an upstream failure the maximum age for stale data remains two hours from the original fetch.

## Service use and data attribution

The included adapter uses the free hosted Open-Meteo endpoints for eligible non-commercial use within the provider's request limits. Deployments that require commercial access need an integration with an eligible provider service. Weather and AQI requests send location coordinates to Open-Meteo. Forward geocoding sends the search term. The provider terms describe the handling of request logs. [Open-Meteo Terms & Privacy](https://open-meteo.com/en/terms) · [Service plans](https://open-meteo.com/en/pricing)

Show the forecast time, freshness, and AQI standard. Credit Open-Meteo next to its data, link to CC BY 4.0, and identify changes such as the AirM-Bridge projection and local-day aggregation. Credit CAMS in the air quality display and GeoNames alongside geocoding results. [Open-Meteo data licence](https://open-meteo.com/en/licence) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) · [Air Quality API credits](https://open-meteo.com/en/docs/air-quality-api) · [Geocoding API credits](https://open-meteo.com/en/docs/geocoding-api)

## Offline China AQI calculation

The providers package exports `calculateChinaAqi` for complete, already averaged inputs. It applies the HJ 633–2026 breakpoints, rounds concentrations as specified by GB/T 8170, and rounds the resulting index up. Supply all concentrations in µg/m³, including CO. An hourly input consists of six one-hour means. A daily input consists of five natural-day means and the day's maximum valid rolling eight-hour ozone mean. The caller supplies the averages and checks their validity. An incomplete input returns `null`. [HJ 633–2026](https://www.mee.gov.cn/ywgz/fgbz/bz/bzwb/jcffbz/202602/t20260225_1144441.shtml) · [HJ 663–2026](https://www.mee.gov.cn/ywgz/fgbz/bz/bzwb/jcffbz/202602/t20260225_1144459.shtml) · [GB/T 8170](https://openstd.samr.gov.cn/bzgk/std/newGbInfo?hcno=7C962A3A9554F626A9305C24B36E6DA6)

```ts
import { calculateChinaAqi } from './packages/providers/index.ts';

calculateChinaAqi('hourly', { so2: 8, no2: 22, co: 650, o3: 49, pm10: 20, pm2_5: 35 }); // 50
```

`calculateDailyChinaAqiFromHourlyMeans(hours, areaClass)` accepts 24 slots from one natural day, in the order of hours ending at 01:00 through 24:00. Supply quality-checked one-hour means in µg/m³, including CO. Use `null` for an unavailable hour or pollutant. Normalize gaseous concentrations to the GB 3095 reference conditions of 298.15 K and 101.325 kPa and use ambient concentrations for particulate matter. [GB 3095–2026](https://www.mee.gov.cn/ywgz/fgbz/bz/bzwb/dqhjbh/dqhjzlbz/202602/t20260225_1144419.shtml)

Each of the five daily means requires at least 20 valid hourly means for its pollutant. The ozone calculation considers 17 eight-hour windows ending from 08:00 through 24:00, each with at least six valid hours. A day with fewer than 14 valid windows qualifies only if the rounded maximum exceeds the ozone limit of the selected area class (100 µg/m³ for class 1 or 160 µg/m³ for class 2). The result requires all six daily concentrations. [HJ 663–2026](https://www.mee.gov.cn/ywgz/fgbz/bz/bzwb/jcffbz/202602/t20260225_1144459.shtml) · [GB 3095–2026](https://www.mee.gov.cn/ywgz/fgbz/bz/bzwb/dqhjbh/dqhjzlbz/202602/t20260225_1144419.shtml)

`calculateChinaAqiReport(period, concentrations)` and `calculateDailyChinaAqiReportFromHourlyMeans(hours, areaClass)` return the AQI and the number of valid pollutants. Under section 5.3.1, an incomplete report includes an AQI only when the valid pollutants yield a value above 100. An AQI of 100 or less requires all six pollutants. Daily reports use the same averaging and validity rules for each pollutant. Supply quality-checked concentrations. [HJ 633–2026](https://www.mee.gov.cn/ywgz/fgbz/bz/bzwb/jcffbz/202602/W020260225366493492011.pdf#page=7)

Open-Meteo supplies instantaneous concentrations at hourly timestamps. The live device API therefore returns `aqi: null` and supports the provider's US AQI through `aqi_us`. [Open-Meteo Air Quality API](https://open-meteo.com/en/docs/air-quality-api#hourly-parameter-definition)

## Hong Kong EPD observation preview

AirM-Bridge calculates a provisional China AQI under HJ 633–2026 from the latest hourly observation for a selected Hong Kong Environmental Protection Department (EPD) station. `createHongKongEpdProvider` from `@airm-bridge/providers/hong-kong-epd` retrieves EPD's public 24-hour feed using a fixed HTTPS URL. Station selection happens locally. The preview describes the station's observation at `observedAt`, in UTC epoch seconds. An observation older than one hour has `freshness: "stale"`. The feed contains past station observations. [EPD monitoring data](https://data.gov.hk/en-data/dataset/hk-epd-airteam-past24hr-pc-of-individual-air-quality-monitoring-stations) · [Management preview configuration](MANAGEMENT.md#hong-kong-epd-observation-preview)

The calculation assumes the feed's gaseous measurements follow EPD's general reference conditions of 293 K and 101.325 kPa. It converts SO₂, NO₂, CO, and O₃ to the GB 3095 reference temperature of 298.15 K at the same pressure and keeps particulate concentrations as supplied. The response identifies the result as `quality: "provisional"` and includes `validPollutants`. The HJ 633 reporting rule above determines when `aqi` is `null`. [EPD reference conditions](https://www.epd.gov.hk/epd/english/environmentinhk/air/air_quality_objectives/air_quality_objectives.html) · [EPD provisional data](https://www.aqhi.gov.hk/en/past-data/provisional-pollutant-data-with-limited-validation.html) · [GB 3095–2026](https://www.mee.gov.cn/ywgz/fgbz/bz/bzwb/dqhjbh/dqhjzlbz/202602/t20260225_1144419.shtml)

When displaying or sharing an observation, include the returned `attribution` and `sourceUrl` and acknowledge the data ownership of the Hong Kong SAR Government and EPD. Identify the China AQI as a calculation by AirM-Bridge using EPD data. [DATA.GOV.HK terms and conditions](https://data.gov.hk/en/terms-and-conditions)
