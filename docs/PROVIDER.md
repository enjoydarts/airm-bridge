# Open-Meteo provider

The provider retrieves weather and US AQI data with separate freshness windows. It uses UTC hourly input and groups samples by the requested IANA timezone. The hourly result contains up to 24 samples. Weather aggregates cover up to 15 local dates and AQI aggregates cover up to five. Daily coverage reports the number of available samples and the expected hours in the local day.

The provider represents unavailable readings or unknown weather codes as null. US AQI remains separate from other AQI standards. The provider supports forward geocoding. Timeouts and upstream failures have bounded retries, stale results are identified explicitly, and simultaneous fetches for the same cache key share work within a Worker isolate.

These are model forecasts. Display the relevant time, freshness, index standard, and data attribution. Review service eligibility before deployment and include attribution to Open-Meteo and the applicable model providers, including CAMS for air quality. Forward geocoding uses GeoNames data through Open-Meteo. [Weather API](https://open-meteo.com/en/docs) · [Air Quality API](https://open-meteo.com/en/docs/air-quality-api) · [Geocoding API](https://open-meteo.com/en/docs/geocoding-api) · [Plans and usage](https://open-meteo.com/en/pricing)
