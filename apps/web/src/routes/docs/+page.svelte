<script lang="ts">
  import { useLanguage } from '#lib/i18n.js';

  const { t } = useLanguage();
</script>

<svelte:head><title>{t('Setup guide', '導入ガイド')} · AirM-Bridge</title></svelte:head>

<div class="page-head">
  <h1>{t('Setup guide', '導入ガイド')}</h1>
  <p>{t('Register a device, choose a location, and verify what the console can see.', 'デバイスを登録し、地点を選び、コンソールで確認できる状態を確認します。')}</p>
</div>

<div class="grid-two">
  <section class="panel stack">
    <h2>{t('Device requirements', '端末の要件')}</h2>
    <p>{t('Device integration is scoped to the owner’s CGS2 running firmware 4.5.6_0175 with the recognized stock app hash. Unknown firmware, models, and app hashes leave the integration disabled.', '端末連携の対象は、対応する純正アプリのハッシュを持ち、ファームウェア 4.5.6_0175 を実行する所有者の CGS2 です。未知の機種、ファームウェア、アプリのハッシュでは連携は無効です。')}</p>
    <p>{t('Confirm the device profile, backup, recovery path, and watchdog behavior before device-side testing. The extension uses independent credentials and preserves the stock app, its TLS verification, and OTA.', '端末側の試験前に、端末の構成、バックアップ、復旧方法、ウォッチドッグの挙動を確認してください。拡張は独立した資格情報を使用し、純正アプリ、TLS 検証、OTA を維持します。')}</p>
  </section>

  <section class="panel stack">
    <h2>{t('Connect to the console', 'コンソールでの設定')}</h2>
    <ol>
      <li>{t('Sign in with your administrator token.', '管理者トークンでログインします。')}</li>
      <li>{t('Register a device and store the new device token securely. If a token is lost, rotate it from the device page.', 'デバイスを登録し、発行されたデバイストークンを安全に保管します。紛失した場合は、デバイスの画面で再発行します。')}</li>
      <li>{t('Save a location with a name, coordinates, and IANA time zone. Assign it from the device page.', '名前、座標、IANA タイムゾーンを指定して地点を保存し、デバイスの画面で割り当てます。')}</li>
    </ol>
    <a class="inline-link" href="/login">{t('Go to sign in', 'ログインへ')}</a>
  </section>

  <section class="panel stack">
    <h2>{t('Verify the device', '端末での確認')}</h2>
    <p>{t('Last seen marks the most recent recorded access to the independent API. The location response shows the revision served by the device API. Check the CGS2 display directly to confirm the physical device shows the expected data.', '最終アクセスは独立 API への最後の記録です。地点の応答は、デバイス API が返したリビジョンを示します。実際の表示は CGS2 の画面で確認してください。')}</p>
    <p>{t('Vistink location updates use a separate write-only sync token. The browser requests a single location when you choose the GPS action.', 'Vistink による地点更新には書き込み専用の同期トークンを使用します。ブラウザーでは、GPS 操作を選んだときに 1 回だけ位置情報を取得します。')}</p>
  </section>

  <section class="panel stack">
    <h2>{t('Data and attribution', 'データと提供元')}</h2>
    <p>{t('Weather and US AQI are model forecasts for the selected place. Use the model time and freshness shown with each value. Use official local advisories for health and safety decisions.', '天気と米国式 AQI は選択地点のモデル予報です。値とともに表示される予報時刻と鮮度を確認してください。健康と安全に関する判断には、地域の公式情報をご利用ください。')}</p>
    <p>{t('Weather and geocoding', '天気・地名検索')} · <a href="https://open-meteo.com/">Open-Meteo</a><br />
      {t('Air quality', '空気質')} · <a href="https://open-meteo.com/en/docs/air-quality-api">Open-Meteo</a>,
      <a href="https://atmosphere.copernicus.eu/">Copernicus Atmosphere Monitoring Service (CAMS)</a></p>
  </section>
</div>

<style>
  ol { margin: 0; padding-left: 1.4rem; }
  li + li { margin-top: .55rem; }
</style>
