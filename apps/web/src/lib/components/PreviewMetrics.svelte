<script lang="ts">
  import { useLanguage, type Localized } from '#lib/i18n.js';
  import { formatNumber, formatTime, type DevicePreview } from '#lib/management.js';

  let { details }: { details: DevicePreview } = $props();
  const { t, language } = useLanguage();

  const skyLabels: Readonly<Partial<Record<string, Localized>>> = {
    CLEAR_DAY: ['Clear', '晴れ'], CLEAR_NIGHT: ['Clear', '晴れ'],
    PARTLY_CLOUDY_DAY: ['Partly cloudy', '時々曇り'], PARTLY_CLOUDY_NIGHT: ['Partly cloudy', '時々曇り'],
    CLOUDY: ['Cloudy', '曇り'], FOG: ['Fog', '霧'], RAIN: ['Rain', '雨'], SNOW: ['Snow', '雪'],
    THUNDERSTORM: ['Thunderstorms', '雷雨'],
  };

  let weather = $derived(details.preview?.weather);
  let air = $derived(details.preview?.airQuality);
  let chinaAqi = $derived(details.preview?.chinaAqi);
  let temperature = $derived(formatNumber(weather?.data?.current?.temperature, language()));
  let airValue = $derived(formatNumber(air?.data?.current?.value, language()));
  let sky = $derived(skyLabels[weather?.data?.current?.skycon ?? '']);
  let zone = $derived(details.assignment?.location.timezone);
</script>

{#if details.assignment}
  {#if details.previewError}
    <p class="notice warning">{t('The forecast provider is temporarily unavailable.', '予報データ提供元に一時的に接続できません。')}</p>
  {/if}
  <div class="metrics">
    <section class="metric compact-stack" aria-label={t('Weather preview', '天気プレビュー')}>
      <div class="section-head">
        <p class="metric-label">{t('Weather', '天気')}</p>
        {#if weather?.freshness === 'stale'}<span class="status-label warning">{t('Stale', '古いデータ')}</span>{/if}
      </div>
      <p class="reading">
        {#if temperature !== null}<span class="numeric">{temperature}</span><span class="unit">&nbsp;°C</span>
        {:else}<span class="missing">{t('Unavailable', '欠測')}</span>{/if}
      </p>
      {#if sky}<p>{t(...sky)}</p>{/if}
      <p class="hint">
        {t('Model forecast adapted from', '加工したモデル予報の出典')}
        <a href="https://open-meteo.com/">Open-Meteo</a> ·
        <a href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a>
      </p>
      {@render timing(weather?.data?.current?.timestamp, weather?.fetchedAt)}
    </section>
    <section class="metric compact-stack" aria-label={t('Air quality preview', '空気質プレビュー')}>
      <div class="section-head">
        <p class="metric-label">{t('US AQI', '米国式 AQI')}</p>
        {#if air?.freshness === 'stale'}<span class="status-label warning">{t('Stale', '古いデータ')}</span>{/if}
      </div>
      <p class="reading">
        {#if airValue !== null}<span class="numeric">{airValue}</span>
        {:else}<span class="missing">{t('Unavailable', '欠測')}</span>{/if}
      </p>
      <p class="hint">
        {t('Model forecast adapted from', '加工したモデル予報の出典')}
        <a href="https://open-meteo.com/en/docs/air-quality-api">Open-Meteo</a> /
        <a href="https://atmosphere.copernicus.eu/">CAMS</a> ·
        <a href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a>
      </p>
      {@render timing(air?.data?.current?.timestamp, air?.fetchedAt)}
    </section>
    {#if chinaAqi}
      {@const value = formatNumber(chinaAqi.aqi, language())}
      {@const observedAt = formatTime(chinaAqi.observedAt, language(), 'Asia/Hong_Kong')}
      <section class="metric compact-stack" aria-label={t('China AQI preview', '中国式 AQI プレビュー')}>
        <div class="section-head">
          <p class="metric-label">{t('China AQI', '中国式 AQI')}</p>
          <span class="status-label">{t('Provisional', '暫定値')}</span>
          {#if chinaAqi.freshness === 'stale'}<span class="status-label warning">{t('Stale', '古いデータ')}</span>{/if}
        </div>
        <p class="reading">
          {#if value !== null}<span class="numeric">{value}</span>
          {:else}<span class="missing">{t('Unavailable', '欠測')}</span>{/if}
        </p>
        <p class="hint">{t('Station', '観測局')} {chinaAqi.station}</p>
        {#if observedAt}<p class="hint">{t('Observed', '観測時刻')} <span class="numeric">{observedAt}</span></p>{/if}
        <p class="hint">
          {t('AirM-Bridge calculation using data from', 'AirM-Bridge の算出に使用したデータの出典')}
          <a href={chinaAqi.sourceUrl}>{chinaAqi.attribution}</a>
        </p>
      </section>
    {/if}
  </div>
{:else}
  <p class="notice">{t('Assign a saved location to see model forecasts.', '保存地点を割り当てるとモデル予報を確認できます。')}</p>
{/if}

{#snippet timing(valid: number | null | undefined, fetched: number | null | undefined)}
  {@const applicable = formatTime(valid, language(), zone)}
  {@const retrieved = formatTime(fetched, language(), zone)}
  {#if applicable}<p class="hint">{t('Valid', '予報時刻')} <span class="numeric">{applicable}</span></p>{/if}
  {#if retrieved}<p class="hint">{t('Fetched', '取得時刻')} <span class="numeric">{retrieved}</span></p>{/if}
{/snippet}

<style>
  .metrics { display: grid; gap: .65rem; }
  .metric { background: var(--soft); border: 1px solid var(--line); border-radius: 10px; padding: .85rem; align-content: start; }
  .metric-label { font-weight: 700; }
  .reading { font-size: clamp(1.55rem, 4vw, 2rem); line-height: 1.12; color: var(--blue-dark); }
  .unit { font-size: .95rem; }
  .missing { color: var(--muted); font-size: 1.15rem; }
  @media (min-width: 34rem) { .metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
</style>
