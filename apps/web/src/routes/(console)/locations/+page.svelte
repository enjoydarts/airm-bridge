<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { useLanguage, type Localized } from '#lib/i18n.js';
  import {
    consoleError, downloadJson, formatTime, isStatus, management, type LocationInput, type Place, type SavedLocation,
  } from '#lib/management.js';

  type Field = 'label' | 'latitude' | 'longitude' | 'timezone';
  type PlaceMetadata = Pick<LocationInput, 'latitude' | 'longitude' | 'country' | 'nameEn' | 'nameJa'>;
  const { t, language } = useLanguage();
  const fieldTitles: Record<Field, Localized> = {
    label: ['Location name', '地点名'],
    latitude: ['Latitude', '緯度'],
    longitude: ['Longitude', '経度'],
    timezone: ['Time zone', 'タイムゾーン'],
  };

  let locations = $state.raw<SavedLocation[]>([]);
  let label = $state('');
  let latitude = $state<number | undefined>();
  let longitude = $state<number | undefined>();
  let timezone = $state('');
  let originalPlace: PlaceMetadata | undefined;
  let editing = $state<string | null>(null);
  let deleting = $state<SavedLocation | null>(null);
  let pending = $state.raw<LocationInput | null>(null);
  let loading = $state(true);
  let working = $state(false);
  let locating = $state(false);
  let loadProblem = $state<Localized | null>(null);
  let gpsProblem = $state<Localized | null>(null);
  let gpsStatus = $state<Localized | null>(null);
  let formProblem = $state<Localized | null>(null);
  let deleteProblem = $state<Localized | null>(null);
  let savedStatus = $state<Localized | null>(null);
  let deleteStatus = $state<Localized | null>(null);
  let invalid = $state.raw<Partial<Record<Field, Localized>>>({});
  let searchName = $state('');
  let searching = $state(false);
  let searchProblem = $state<Localized | null>(null);
  let places = $state.raw<Place[] | null>(null);
  let errorSummary = $state<HTMLElement>();
  let reviewHeading = $state<HTMLHeadingElement>();
  let nameInput = $state<HTMLInputElement>();

  onMount(() => { void load(); });

  async function load() {
    loading = true;
    loadProblem = null;
    try {
      ({ locations } = await management.listLocations());
    } catch (error) {
      loadProblem = consoleError(error);
    } finally {
      loading = false;
    }
  }

  function resetReview() {
    pending = null;
    invalid = {};
    formProblem = null;
  }

  function openEditor(location?: SavedLocation) {
    resetReview();
    savedStatus = null;
    gpsProblem = null;
    gpsStatus = null;
    editing = location?.id ?? null;
    label = location?.label ?? '';
    latitude = location?.latitude;
    longitude = location?.longitude;
    timezone = location?.timezone ?? '';
    originalPlace = location;
    if (location) nameInput?.focus();
  }

  function useGps() {
    gpsProblem = null;
    gpsStatus = null;
    if (!navigator.geolocation) {
      gpsProblem = ['Browser location is unavailable. Enter coordinates below.', 'ブラウザーの位置情報を利用できません。下の欄に座標を入力してください。'];
      return;
    }

    locating = true;
    navigator.geolocation.getCurrentPosition(({ coords }) => {
      resetReview();
      const gpsLatitude = Number(coords.latitude.toFixed(6));
      const gpsLongitude = Number(coords.longitude.toFixed(6));
      if (originalPlace &&
          Number(originalPlace.latitude.toFixed(6)) === gpsLatitude &&
          Number(originalPlace.longitude.toFixed(6)) === gpsLongitude) {
        ({ latitude, longitude } = originalPlace);
      } else {
        latitude = gpsLatitude;
        longitude = gpsLongitude;
      }
      if (!timezone) timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      gpsStatus = ['Coordinates filled in. Check the location name and time zone before saving.', '座標を入力しました。地名とタイムゾーンを確認してから保存してください。'];
      locating = false;
    }, (error) => {
      gpsProblem = error.code === 1
        ? ['Location permission was denied. Enter coordinates below.', '位置情報の許可が拒否されました。下の欄に座標を入力してください。']
        : ['Location could not be determined. Enter coordinates below.', '位置情報を取得できませんでした。下の欄に座標を入力してください。'];
      locating = false;
    }, { maximumAge: 0, timeout: 12_000 });
  }

  async function search(event: SubmitEvent) {
    event.preventDefault();
    const query = searchName.trim();
    if (!query || searching) return;
    searching = true;
    searchProblem = null;
    places = null;
    try {
      ({ places } = await management.searchLocations(query));
    } catch (error) {
      searchProblem = isStatus(error, 502)
        ? ['Place search is unavailable. Enter coordinates manually.', '地名検索を利用できません。座標を手入力してください。']
        : consoleError(error);
    } finally {
      searching = false;
    }
  }

  function usePlace(place: Place) {
    resetReview();
    gpsProblem = null;
    gpsStatus = null;
    label = place.name;
    latitude = place.latitude;
    longitude = place.longitude;
    timezone = place.timezone;
    originalPlace = place;
    places = null;
    nameInput?.focus();
  }

  function validTimeZone(value: string): boolean {
    if (!/^[A-Za-z]/u.test(value)) return false;
    try {
      new Intl.DateTimeFormat('en', { timeZone: value });
      return true;
    } catch {
      return false;
    }
  }

  async function review(event: SubmitEvent) {
    event.preventDefault();
    resetReview();
    savedStatus = null;
    const name = label.trim();
    const zone = timezone.trim();
    const errors: Partial<Record<Field, Localized>> = {};
    if (!name) errors.label = ['Enter a location name.', '地点名を入力してください。'];
    if (latitude === undefined || !Number.isFinite(latitude) || Math.abs(latitude) > 90) {
      errors.latitude = ['Enter a number from −90 to 90.', '−90 から 90 までの数値を入力してください。'];
    }
    if (longitude === undefined || !Number.isFinite(longitude) || Math.abs(longitude) > 180) {
      errors.longitude = ['Enter a number from −180 to 180.', '−180 から 180 までの数値を入力してください。'];
    }
    if (!validTimeZone(zone)) errors.timezone = ['Use an IANA name such as Asia/Tokyo or UTC.', 'Asia/Tokyo や UTC などの IANA 名を入力してください。'];

    if (Object.keys(errors).length || latitude === undefined || longitude === undefined) {
      invalid = errors;
      await tick();
      errorSummary?.focus();
      return;
    }
    const metadata = originalPlace?.latitude === latitude && originalPlace.longitude === longitude
      ? originalPlace
      : undefined;
    pending = {
      label: name, latitude, longitude, timezone: zone,
      country: metadata?.country ?? null, nameEn: metadata?.nameEn ?? null, nameJa: metadata?.nameJa ?? null,
    };
    await tick();
    reviewHeading?.focus();
  }

  async function save() {
    if (!pending || working || loading) return;
    working = true;
    formProblem = null;
    try {
      const { location } = await management.saveLocation(pending, editing ?? undefined);
      const exists = locations.some((item) => item.id === location.id);
      locations = exists ? locations.map((item) => item.id === location.id ? location : item) : [...locations, location];
      openEditor();
      savedStatus = ['Location saved.', '地点を保存しました。'];
    } catch (error) {
      formProblem = consoleError(error);
    } finally {
      working = false;
    }
    if (savedStatus) {
      await tick();
      nameInput?.focus();
    }
  }

  async function remove() {
    if (!deleting || working) return;
    working = true;
    deleteProblem = null;
    deleteStatus = null;
    try {
      await management.deleteLocation(deleting.id);
      locations = locations.filter((location) => location.id !== deleting?.id);
      if (editing === deleting.id) openEditor();
      deleting = null;
      deleteStatus = ['Location deleted.', '地点を削除しました。'];
    } catch (error) {
      deleteProblem = isStatus(error, 409)
        ? ['This location is assigned to a device. Clear or replace the assignment before deleting it.', 'この地点はデバイスに割り当てられています。割り当てを解除するか、別の地点に変更してから削除してください。']
        : consoleError(error);
    } finally {
      working = false;
    }
  }

  function exportLocations() {
    const records = locations.map(({ label, latitude, longitude, timezone, country, nameEn, nameJa }) =>
      ({ label, latitude, longitude, timezone, country, nameEn, nameJa }));
    downloadJson(records, 'airm-bridge-locations.json');
  }
</script>

<svelte:head><title>{t('Locations', '保存地点')} · AirM-Bridge</title></svelte:head>

<div class="page-head">
  <h1>{t('Locations', '保存地点')}</h1>
  <p>{t('Save reusable locations, then assign them from a device page.', 'よく使う地点を保存し、デバイスの画面で割り当てます。')}</p>
</div>

<div class="grid-two split">
  <section class="panel stack">
    <h2>{editing ? t('Edit location', '地点を編集') : t('Add a location', '地点を追加')}</h2>
    <form class="stack search" onsubmit={search}>
      <div class="field">
        <label for="place-search">{t('Search by place name', '地名で検索')}</label>
        <input id="place-search" type="search" required maxlength="128" bind:value={searchName} aria-describedby="geocoding-provider" />
      </div>
      <button type="submit" disabled={searching || working || locating}>{searching ? t('Searching…', '検索中…') : t('Search', '検索')}</button>
    </form>
    <p id="geocoding-provider" class="hint">
      {t('Place search adapted from', '加工した地名検索データの出典')}
      <a href="https://open-meteo.com/en/docs/geocoding-api">Open-Meteo</a> /
      <a href="https://www.geonames.org/">GeoNames</a> ·
      <a href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a>
    </p>
    {#if searchProblem}<p class="notice error" role="alert">{t(...searchProblem)}</p>{/if}
    {#if places}
      {#if places.length}
        <ul class="place-list" aria-label={t('Search results', '検索結果')}>
          {#each places as place (place.id)}
            <li><button type="button" class="compact-stack" onclick={() => usePlace(place)} disabled={working || locating}>
              <strong>{place.name}</strong>
              <span class="hint">{[place.region, place.country, place.timezone].filter(Boolean).join(' · ')}</span>
            </button></li>
          {/each}
        </ul>
      {:else}
        <p role="status" class="notice">{t('No places matched. Try another name or enter coordinates below.', '一致する地点がありません。別の地名で検索するか、下の欄に座標を入力してください。')}</p>
      {/if}
    {/if}
    <div class="actions">
      <button type="button" onclick={useGps} disabled={working || locating}>{locating ? t('Reading location…', '位置情報を取得中…') : t('Use my location', '現在地を使う')}</button>
    </div>
    {#if gpsProblem}<p class="notice warning" role="alert">{t(...gpsProblem)}</p>{/if}
    {#if gpsStatus}<p class="notice" role="status">{t(...gpsStatus)}</p>{/if}

    <form class="stack coordinate-form" onsubmit={review} oninput={resetReview} novalidate>
      {#if Object.keys(invalid).length}
        <div class="notice error" role="alert" tabindex="-1" bind:this={errorSummary}>
          <strong>{t('Check the highlighted fields.', '以下の入力欄を確認してください。')}</strong>
          <ul>
            {#each Object.entries(invalid) as [field, error] (field)}
              <li><a href="#place-{field}">{t(...fieldTitles[field as Field])}</a> · {t(...error)}</li>
            {/each}
          </ul>
        </div>
      {/if}
      <fieldset class="stack" disabled={working || locating}>
        {@render field('label', 'text')}
        <div class="field-grid">
          {@render field('latitude', 'number')}
          {@render field('longitude', 'number')}
        </div>
        {@render field('timezone', 'text')}
      </fieldset>
      {#if savedStatus}<p class="notice success" role="status">{t(...savedStatus)}</p>{/if}
      <div class="actions">
        <button class="primary" type="submit" disabled={loading || working || locating || pending !== null}>{t('Review location', '地点を確認')}</button>
        {#if editing}
          <button type="button" onclick={() => openEditor()} disabled={working || locating}>{t('Cancel edit', '編集をキャンセル')}</button>
        {/if}
      </div>
    </form>

    {#if pending}
      <section class="notice stack" aria-labelledby="location-review">
        <h3 id="location-review" tabindex="-1" bind:this={reviewHeading}>{t('Confirm location', '保存する地点を確認')}</h3>
        <dl class="rows">
          <div><dt>{t(...fieldTitles.label)}</dt><dd>{pending.label}</dd></div>
          <div><dt>{t(...fieldTitles.latitude)}</dt><dd class="numeric">{pending.latitude}</dd></div>
          <div><dt>{t(...fieldTitles.longitude)}</dt><dd class="numeric">{pending.longitude}</dd></div>
          <div><dt>{t(...fieldTitles.timezone)}</dt><dd>{pending.timezone}</dd></div>
        </dl>
        {#if formProblem}<p class="notice error" role="alert">{t(...formProblem)}</p>{/if}
        <div class="actions">
          <button class="primary" type="button" onclick={save} disabled={working || locating}>{working ? t('Saving…', '保存中…') : t('Save location', '地点を保存')}</button>
          <button type="button" disabled={working} onclick={() => { pending = null; nameInput?.focus(); }}>{t('Back to edit', '入力に戻る')}</button>
        </div>
      </section>
    {/if}
  </section>

  <section class="panel stack" aria-labelledby="saved-title">
    <div class="section-head">
      <h2 id="saved-title">{t('Saved locations', '保存済み地点')}</h2>
      <button type="button" onclick={exportLocations} disabled={loading || locations.length === 0}>{t('Export JSON', 'JSON をエクスポート')}</button>
    </div>
    {#if loading}<p class="muted" role="status">{t('Loading locations…', '地点を読み込み中…')}</p>{/if}
    {#if loadProblem}
      <p class="notice error" role="alert">{t(...loadProblem)}</p>
      <div class="actions"><button type="button" onclick={load}>{t('Retry', '再試行')}</button></div>
    {/if}
    {#if deleteStatus}<p class="notice success" role="status">{t(...deleteStatus)}</p>{/if}
    {#if !loading && !loadProblem && !locations.length}
      <p class="muted">{t('You have no manually saved locations yet.', '手動で保存した地点はありません。')}</p>
    {/if}
    <p><a class="inline-link" href="/devices">{t('View device assignments', 'デバイスの割り当て地点を確認')}</a></p>
    {#each locations as location (location.id)}
      <article class="location compact-stack">
        <h3>{location.label}</h3>
        <p><span class="numeric">{location.latitude}, {location.longitude}</span> · {location.timezone}</p>
        {#if location.updatedAt}<p class="hint">{t('Updated', '更新時刻')} {formatTime(location.updatedAt, language(), location.timezone) ?? '—'}</p>{/if}
        <div class="actions">
          <button type="button" aria-label={`${t('Edit', '編集')} ${location.label}`} disabled={locating || working} onclick={() => openEditor(location)}>{t('Edit', '編集')}</button>
          <button type="button" aria-label={`${t('Delete', '削除')} ${location.label}`} disabled={locating || working}
            class="danger" onclick={() => { deleting = location; deleteProblem = null; }}>{t('Delete', '削除')}</button>
        </div>
        {#if deleting?.id === location.id}
          <section class="notice warning stack" aria-label={t('Confirm deletion', '削除を確認')}>
            <p>{t('Delete this saved location?', 'この保存地点を削除しますか？')}</p>
            {#if deleteProblem}<p class="field-error" role="alert">{t(...deleteProblem)}</p>{/if}
            <div class="actions">
              <button type="button" class="danger" onclick={remove} disabled={working}>{t('Confirm deletion', '削除する')}</button>
              <button type="button" onclick={() => deleting = null} disabled={working}>{t('Cancel', 'キャンセル')}</button>
            </div>
          </section>
        {/if}
      </article>
    {/each}
  </section>
</div>

{#snippet field(key: Field, kind: 'text' | 'number')}
  <div class="field">
    <label for="place-{key}">{t(...fieldTitles[key])}</label>
    {#if key === 'label'}
      <input id="place-{key}" type="text" bind:this={nameInput} bind:value={label} maxlength="128" required
        aria-invalid={!!invalid[key]} aria-describedby={invalid[key] ? 'error-' + key : undefined} />
    {:else if kind === 'number'}
      <input id="place-{key}" type="number" step="any" inputmode="decimal" required
        bind:value={() => key === 'latitude' ? latitude : longitude, (value) => { if (key === 'latitude') latitude = value; else longitude = value; }}
        aria-invalid={!!invalid[key]} aria-describedby={invalid[key] ? 'error-' + key : undefined} />
    {:else}
      <input id="place-{key}" type="text" maxlength="128" placeholder="Asia/Tokyo" required bind:value={timezone}
        aria-invalid={!!invalid[key]} aria-describedby={invalid[key] ? 'error-' + key : undefined} />
    {/if}
    {#if invalid[key]}<p class="field-error" id="error-{key}">{t(...invalid[key])}</p>{/if}
  </div>
{/snippet}

<style>
  .search { display: flex; flex-wrap: wrap; align-items: end; gap: .7rem; }
  .search > .field { flex: 1 1 13rem; }
  .place-list { display: grid; gap: .5rem; list-style: none; padding: 0; margin: 0; }
  .place-list button { width: 100%; justify-content: start; display: grid; text-align: left; }
  .coordinate-form, .location { border-top: 1px solid var(--line); padding-top: 1rem; }
  ul { margin-bottom: 0; }
</style>
