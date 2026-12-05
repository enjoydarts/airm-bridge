<script lang="ts">
  import { useLanguage } from '#lib/i18n.js';

  const { t } = useLanguage();
</script>

<svelte:head>
  <title>AirM-Bridge</title>
  <meta name="description" content={t('Manage the location and outdoor data for your own CGS2 air monitor.', 'ご自身の CGS2 空気質モニターの地点と屋外データを管理できます。')} />
</svelte:head>

<section class="hero">
  <div class="hero-copy">
    <h1>{t('Your air monitor. Your location. Your data.', '空気質モニターに、選んだ地点のデータを。')}</h1>
    <p>{t('Set the location for your CGS2 and preview the weather and US Air Quality Index from independent data sources.', 'CGS2 の地点を設定し、独立したデータ提供元の天気予報と米国式 AQI を確認できます。')}</p>
    <div class="actions">
      <a class="button primary" href="/devices">{t('Open the console', 'コンソールを開く')}</a>
      <a class="button secondary" href="/docs">{t('Read the setup guide', '導入ガイドを読む')}</a>
    </div>
  </div>
  <div class="hero-art" aria-hidden="true">
    <div class="map-grid"></div>
    <div class="map-orbit first"></div>
    <div class="map-orbit second"></div>
    <div class="map-orbit third"></div>
    <div class="map-point"></div>
    <div class="map-point outer"></div>
  </div>
</section>

<div class="overview-grid">
  <section class="panel compact-stack">
    <h2>{t('Supported setup', '対応する構成')}</h2>
    <p class="muted">{t('AirM-Bridge is an unofficial extension for the owner’s CGS2 on firmware 4.5.6_0175. The device integration also requires the recognized stock app hash.', 'AirM-Bridge は、ファームウェア 4.5.6_0175 を搭載した所有者の CGS2 向け非公式拡張です。端末連携には対応する純正アプリのハッシュが必要です。')}</p>
  </section>
  <section class="panel compact-stack">
    <h2>{t('Location control', '地点を選ぶ')}</h2>
    <p class="muted">{t('Search for a place, enter coordinates, or grant browser location access. Save the place and assign it to a registered device.', '地名検索、座標入力、またはブラウザーの位置情報で地点を選びます。保存した地点を登録済みデバイスに割り当てられます。')}</p>
  </section>
  <section class="panel compact-stack">
    <h2>{t('Forecast data', '予報データ')}</h2>
    <p class="muted">{t('Check the forecast time and data freshness in the console. Weather and outdoor air quality are model estimates.', 'コンソールで予報の時刻と鮮度を確認できます。天気と屋外の空気質にはモデル推定値を使用します。')}</p>
  </section>
</div>

<style>
  .hero { display: grid; min-height: 23rem; overflow: hidden; border-radius: 20px; background: #102c49; color: #f7fbff; }
  .hero-copy { z-index: 1; display: grid; gap: 1.25rem; align-content: center; padding: clamp(1.35rem, 5vw, 3.5rem); }
  h1 { font-size: clamp(2.45rem, 6vw, 4.5rem); letter-spacing: -.055em; max-width: 12ch; text-wrap: initial; }
  h1:lang(ja) { font-size: clamp(2rem, 5vw, 3.3rem); max-width: 16ch; letter-spacing: -.025em; }
  .hero p { color: #d2e4f6; max-width: 49ch; }
  .hero .primary { color: #123960; background: #e9f3fd; border-color: #e9f3fd; }
  .hero .primary:hover { background: #fff; }
  .secondary { color: #e9f3fd; background: transparent; border-color: #88a4c0; }
  .secondary:hover { background: #1d466c; color: white; }
  .hero a:focus-visible { outline-color: #b3dbff; }
  .hero-art {
    position: relative; min-height: 9rem; overflow: hidden;
    background: radial-gradient(ellipse at 55% 47%, #4378a7 0%, #1c4a72 28%, #102c49 74%);
  }
  .map-grid {
    position: absolute; inset: 0;
    background-image: linear-gradient(#b7d5ef25 1px, transparent 1px), linear-gradient(90deg, #b7d5ef25 1px, transparent 1px);
    background-size: 30px 30px;
    mask-image: radial-gradient(ellipse at 55% 47%, #000, transparent 76%);
  }
  .map-orbit, .map-point { position: absolute; top: 47%; left: 55%; translate: -50% -50%; border-radius: 50%; aspect-ratio: 1; }
  .map-orbit { border: 1px solid #bfddf578; width: 6rem; }
  .map-orbit.second { width: 11rem; border-color: #bfddf54d; }
  .map-orbit.third { width: 17rem; border-color: #bfddf532; }
  .map-point { width: 13px; border: 2px solid #e8f6ff; background: #83b9e7; box-shadow: 0 0 0 8px #b7def43b; }
  .map-point.outer { width: 6px; left: 70%; top: 35%; box-shadow: 0 0 0 5px #b7def42b; }
  .overview-grid { display: grid; gap: 1rem; margin-top: 1rem; }
  @media (min-width: 48rem) {
    .hero { grid-template-columns: 7fr 5fr; }
    .overview-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  }
</style>
