<script lang="ts">
  import { flushSync, onMount } from 'svelte';
  import TokenPanel from '#lib/components/TokenPanel.svelte';
  import PreviewMetrics from '#lib/components/PreviewMetrics.svelte';
  import { useLanguage, type Localized } from '#lib/i18n.js';
  import { consoleError, formatTime, management, type Device, type DevicePreview } from '#lib/management.js';

  const { t, language } = useLanguage();
  let devices = $state.raw<Device[]>([]);
  let previews = $state.raw<Record<string, DevicePreview | null>>({});
  let label = $state('');
  let loading = $state(true);
  let saving = $state(false);
  let loadProblem = $state<Localized | null>(null);
  let createProblem = $state<Localized | null>(null);
  let issuedToken = $state<string | null>(null);
  let refreshId = 0;

  onMount(() => { void refresh(); });

  async function readPreview(id: string, requestedBy: number) {
    try {
      const data = await management.preview(id);
      if (requestedBy === refreshId) previews = { ...previews, [id]: data };
    } catch (error) {
      consoleError(error);
      if (requestedBy === refreshId) previews = { ...previews, [id]: null };
    }
  }

  async function refresh() {
    const current = ++refreshId;
    loading = true;
    loadProblem = null;
    try {
      ({ devices } = await management.listDevices());
      previews = {};
      for (const device of devices) {
        if (!device.revokedAt) void readPreview(device.id, current);
      }
    } catch (error) {
      loadProblem = consoleError(error);
    } finally {
      loading = false;
    }
  }

  async function register(event: SubmitEvent) {
    event.preventDefault();
    if (saving || loading) return;
    createProblem = null;
    const name = label.trim();
    if (!name) {
      createProblem = ['Enter a device name.', 'デバイス名を入力してください。'];
      return;
    }
    saving = true;
    try {
      const created = await management.createDevice(name);
      issuedToken = created.token;
      devices = [...devices, created.device];
      previews = { ...previews, [created.device.id]: { device: created.device, assignment: null, preview: null } };
      label = '';
    } catch (error) {
      createProblem = consoleError(error);
    } finally {
      saving = false;
    }
  }
</script>

<svelte:head><title>{t('Devices', 'デバイス')} · AirM-Bridge</title></svelte:head>
<svelte:window onpagehide={() => flushSync(() => { issuedToken = null; })} />

<div class="page-head">
  <h1>{t('Devices', 'デバイス')}</h1>
  <p>{t('View each device’s latest API access, assigned location, and outdoor forecast.', 'デバイスごとの最新 API アクセス、割り当て地点、屋外予報を確認できます。')}</p>
</div>

<div class="stack">
  <section class="panel stack">
    <h2>{t('Register a device', 'デバイスを登録')}</h2>
    <form class="register" onsubmit={register}>
      <div class="field">
        <label for="new-device">{t('Device name', 'デバイス名')}</label>
        <input id="new-device" type="text" autocomplete="off" maxlength="128" required bind:value={label}
          aria-invalid={createProblem !== null} aria-describedby={createProblem ? 'device-create-error' : undefined} />
      </div>
      <button class="primary" type="submit" disabled={saving || loading || issuedToken !== null}>
        {saving ? t('Registering…', '登録中…') : t('Register device', 'デバイスを登録')}
      </button>
    </form>
    {#if createProblem}<p id="device-create-error" class="notice error" role="alert">{t(...createProblem)}</p>{/if}
    {#if issuedToken}<TokenPanel token={issuedToken} kind="device" dismiss={() => issuedToken = null} />{/if}
  </section>

  <section class="stack" aria-labelledby="registered-title">
    <div class="section-head">
      <h2 id="registered-title">{t('Registered devices', '登録済みデバイス')}</h2>
      <button type="button" onclick={refresh} disabled={loading || saving}>{t('Refresh', '更新')}</button>
    </div>
    {#if loadProblem}<p class="notice error" role="alert">{t(...loadProblem)}</p>{/if}
    {#if loading}
      <p class="panel muted" role="status">{t('Loading devices…', 'デバイスを読み込み中…')}</p>
    {:else if !loadProblem && devices.length === 0}
      <p class="panel muted">{t('You have no registered devices yet.', '登録済みのデバイスはありません。')}</p>
    {:else}
      <div class="grid-two">
        {#each devices as device (device.id)}
          {@const details = previews[device.id]}
          {@const timeZone = details?.assignment?.location.timezone}
          <article class="panel stack">
            <div class="section-head">
              <h3><a class="inline-link" href="/devices/{encodeURIComponent(device.id)}">{device.label}</a></h3>
              {#if device.revokedAt}
                <span class="status-label bad">{t('Revoked', '失効済み')}</span>
              {:else if device.lastSeenAt}
                <span class="status-label good">{t('API access recorded', 'API アクセスあり')}</span>
              {:else}
                <span class="status-label">{t('Awaiting API access', 'API アクセス待ち')}</span>
              {/if}
            </div>
            <dl class="rows">
              <div><dt>{t('Last seen', '最終アクセス')}</dt><dd>{formatTime(device.lastSeenAt, language(), timeZone) ?? t('No access recorded', 'アクセス記録なし')}</dd></div>
              {#if details}
                <div><dt>{t('Current location', '割り当て地点')}</dt><dd>{details.assignment?.location.label ?? t('Unassigned', '未割り当て')}</dd></div>
                {#if details.assignment}
                  <div><dt>{t('Updated', '更新時刻')}</dt><dd>{formatTime(details.assignment.updatedAt, language(), timeZone) ?? '—'}</dd></div>
                {/if}
              {/if}
            </dl>
            {#if details}
              <PreviewMetrics {details} />
            {:else if details === null}
              <p class="notice warning">{t('Preview unavailable. Refresh to try again.', 'プレビューを取得できません。更新して再試行してください。')}</p>
            {:else if !device.revokedAt}
              <p class="hint">{t('Loading preview…', 'プレビューを読み込み中…')}</p>
            {/if}
          </article>
        {/each}
      </div>
    {/if}
  </section>
</div>

<style>
  .register { display: flex; flex-wrap: wrap; align-items: end; gap: .7rem; }
  .register .field { flex: 1 1 16rem; }
  h3 { font-size: 1.2rem; }
</style>
