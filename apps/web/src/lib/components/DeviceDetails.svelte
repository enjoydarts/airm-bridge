<script lang="ts">
  import { goto } from '$app/navigation';
  import { flushSync, onMount } from 'svelte';
  import { useLanguage, type Localized } from '#lib/i18n.js';
  import {
    consoleError, downloadJson, formatTime, isStatus, management, type DevicePreview, type SavedLocation,
  } from '#lib/management.js';
  import PreviewMetrics from './PreviewMetrics.svelte';
  import TokenPanel from './TokenPanel.svelte';

  type CredentialAction = 'rotate' | 'issueSync' | 'revokeSync' | 'revokeDevice';
  let { id }: { id: string } = $props();
  const { t, language } = useLanguage();

  const confirmations: Record<CredentialAction, { description: Localized; title: Localized }> = {
    rotate: {
      title: ['Rotate device token', 'デバイストークンを再発行'],
      description: ['The previous device token stops working immediately. Add the new token to the device configuration.', '現在のデバイストークンはすぐに失効します。新しいトークンを端末設定に登録してください。'],
    },
    issueSync: {
      title: ['Issue location sync token', '地点同期トークンを発行'],
      description: ['This write-only token lets Vistink update the device’s assigned location. Any previous sync token stops working.', 'この書き込み専用トークンで Vistink が割り当て地点を更新できます。以前の同期トークンは失効します。'],
    },
    revokeSync: {
      title: ['Revoke sync token', '同期トークンを失効'],
      description: ['Location updates using the current sync token will be rejected.', '現在の同期トークンを使用した地点更新は拒否されます。'],
    },
    revokeDevice: {
      title: ['Revoke device', 'デバイスを失効'],
      description: ['This removes the location assignment and immediately revokes the device and sync tokens.', '割り当て地点が解除され、デバイストークンと同期トークンはすぐに失効します。'],
    },
  };

  let details = $state.raw<DevicePreview | null>(null);
  let timeZone = $derived(details?.assignment?.location.timezone);
  let locations = $state.raw<SavedLocation[]>([]);
  let readProblem = $state<Localized | null>(null);
  let locationsProblem = $state<Localized | null>(null);
  let loading = $state(true);
  let assignmentReady = $state(false);
  let busy = $state(false);
  let label = $state('');
  let selected = $state('');
  let assignmentProblem = $state<Localized | null>(null);
  let assignmentStatus = $state<Localized | null>(null);
  let pendingClear = $state<{ label: string; revision: number } | null>(null);
  let nameProblem = $state<Localized | null>(null);
  let nameStatus = $state<Localized | null>(null);
  let credentialProblem = $state<Localized | null>(null);
  let credentialStatus = $state<Localized | null>(null);
  let confirmation = $state<CredentialAction | null>(null);
  let issued = $state.raw<{ token: string; kind: 'device' | 'sync' } | null>(null);

  let candidate = $derived(locations.find((location) => location.id === selected));
  let revision = $derived(details?.locationRevision ?? details?.assignment?.revision ?? 0);
  let lastServedRevision = $derived(details?.assignment?.lastServedRevision ?? null);

  onMount(() => { void refresh(); });

  async function loadPreview(resetEditor = false) {
    readProblem = null;
    try {
      details = await management.preview(id);
      assignmentReady = true;
      if (resetEditor) {
        label = details.device.label;
        selected = details.assignment?.locationId ?? '';
      }
    } catch (error) {
      assignmentReady = false;
      readProblem = consoleError(error);
    }
  }

  async function loadLocations() {
    locationsProblem = null;
    try {
      ({ locations } = await management.listLocations());
    } catch (error) {
      locationsProblem = consoleError(error);
    }
  }

  async function refresh() {
    pendingClear = null;
    loading = true;
    await Promise.all([loadPreview(!details), loadLocations()]);
    loading = false;
  }

  function assign(event: SubmitEvent) {
    event.preventDefault();
    if (candidate) return updateAssignment(candidate.id, revision);
  }

  function clearAssignment() {
    if (pendingClear) return updateAssignment(null, pendingClear.revision);
  }

  async function updateAssignment(locationId: string | null, expectedRevision: number) {
    if (busy || loading || !assignmentReady || !details) return;
    busy = true;
    pendingClear = null;
    assignmentProblem = null;
    assignmentStatus = null;
    try {
      if (locationId === null) {
        const { revision: locationRevision } = await management.clearLocation(id, expectedRevision);
        details = { device: details.device, assignment: null, locationRevision, preview: null };
        selected = '';
        assignmentStatus = ['Assigned location cleared.', '地点の割り当てを解除しました。'];
      } else {
        const { assignment } = await management.assignLocation(id, locationId, expectedRevision);
        details = { device: details.device, assignment, preview: null };
        assignmentStatus = ['Location assigned.', '地点を割り当てました。'];
      }
      await loadPreview();
    } catch (error) {
      if (isStatus(error, 409)) {
        assignmentReady = false;
        assignmentProblem = [
          'The assignment changed while you were editing. Review the latest location and confirm your selection again.',
          '編集中に割り当てが変更されました。最新の地点を確認してから操作をやり直してください。',
        ];
        await Promise.all([loadPreview(), loadLocations()]);
      } else {
        assignmentProblem = consoleError(error);
      }
    } finally {
      busy = false;
    }
  }

  async function exportCurrentLocation() {
    if (!details?.assignment || !assignmentReady || loading || busy) return;
    busy = true;
    assignmentProblem = null;
    try {
      downloadJson(await management.exportLocation(id), 'airm-bridge-current-location.json');
    } catch (error) {
      if (isStatus(error, 404)) {
        await loadPreview();
        assignmentProblem = ['There is no current assignment to export.', 'エクスポートできる割り当て地点がありません。'];
      } else {
        assignmentProblem = consoleError(error);
      }
    } finally {
      busy = false;
    }
  }

  async function rename(event: SubmitEvent) {
    event.preventDefault();
    if (!details || busy) return;
    const name = label.trim();
    nameProblem = null;
    nameStatus = null;
    if (!name) {
      nameProblem = ['Enter a device name.', 'デバイス名を入力してください。'];
      return;
    }
    busy = true;
    try {
      const { device } = await management.renameDevice(id, name);
      details = { ...details, device };
      label = device.label;
      nameStatus = ['Device name updated.', 'デバイス名を更新しました。'];
    } catch (error) {
      nameProblem = consoleError(error);
    } finally {
      busy = false;
    }
  }

  async function updateCredential(action: CredentialAction) {
    if (!details || busy) return;
    busy = true;
    credentialProblem = null;
    credentialStatus = null;
    try {
      if (action === 'revokeDevice') {
        await management.revokeDevice(id);
        issued = null;
        await goto('/devices', { replace: true });
      } else if (action === 'revokeSync') {
        await management.revokeSyncToken(id);
        details = { ...details, device: { ...details.device, syncTokenEnabled: false } };
        if (issued?.kind === 'sync') issued = null;
        credentialStatus = ['Location sync token revoked.', '地点同期トークンを失効しました。'];
      } else {
        const result = await (action === 'rotate' ? management.rotateToken(id) : management.issueSyncToken(id));
        details = { ...details, device: result.device };
        issued = { token: result.token, kind: action === 'rotate' ? 'device' : 'sync' };
      }
      confirmation = null;
    } catch (error) {
      credentialProblem = consoleError(error);
    } finally {
      busy = false;
    }
  }
</script>

<svelte:head><title>{t('Device details', 'デバイス詳細')} · AirM-Bridge</title></svelte:head>
<svelte:window onpagehide={() => flushSync(() => { issued = null; })} />

<div class="page-head">
  <a class="inline-link" href="/devices">{t('All devices', 'デバイス一覧')}</a>
  <h1>{details?.device.label ?? t('Device details', 'デバイス詳細')}</h1>
</div>

<div class="stack">
  {#if readProblem}<p class="notice error" role="alert">{t(...readProblem)}</p>{/if}
  {#if loading && !details}
    <p class="panel muted" role="status">{t('Loading device…', 'デバイスを読み込み中…')}</p>
  {:else if details}
    <div class="grid-two split">
      <section class="panel stack" aria-labelledby="device-status-title">
        <div class="section-head">
          <h2 id="device-status-title">{t('Device status', 'デバイスの状態')}</h2>
          <button type="button" onclick={refresh} disabled={loading || busy}>{t('Refresh', '更新')}</button>
        </div>
        {#if details.device.revokedAt}
          <p class="notice error">{t('This device has been revoked.', 'このデバイスは失効済みです。')}</p>
        {/if}
        <dl class="rows">
          <div><dt>{t('Last seen', '最終アクセス')}</dt><dd>{formatTime(details.device.lastSeenAt, language(), timeZone) ?? t('No access recorded', 'アクセス記録なし')}</dd></div>
          <div><dt>{t('Current location', '割り当て地点')}</dt><dd>{details.assignment?.location.label ?? t('Unassigned', '未割り当て')}</dd></div>
          <div><dt>{t('Location revision', '地点リビジョン')}</dt><dd class="numeric">{revision}</dd></div>
          {#if details.assignment}
            <div><dt>{t('Latitude', '緯度')}</dt><dd class="numeric">{details.assignment.location.latitude}</dd></div>
            <div><dt>{t('Longitude', '経度')}</dt><dd class="numeric">{details.assignment.location.longitude}</dd></div>
            <div><dt>{t('Time zone', 'タイムゾーン')}</dt><dd>{details.assignment.location.timezone}</dd></div>
            <div>
              <dt>{t('Location API response', '地点APIの応答')}</dt>
              <dd>
                {#if lastServedRevision === null}
                  {t('No location response recorded', '地点の応答記録なし')}
                {:else if lastServedRevision === revision}
                  {t('Current revision served', '現在のリビジョンを応答済み')}
                {:else}
                  {t(`Revision ${lastServedRevision} served`, `リビジョン ${lastServedRevision} を応答済み`)}
                {/if}
              </dd>
            </div>
            <div><dt>{t('Source', '設定元')}</dt><dd>{details.assignment.source === 'sync' ? t('Location sync', '地点同期') : t('Saved location', '保存地点')}</dd></div>
            <div><dt>{t('Location updated', '地点の更新時刻')}</dt><dd>{formatTime(details.assignment.updatedAt, language(), timeZone) ?? '—'}</dd></div>
            {#if details.assignment.observedAt}
              <div><dt>{t('GPS observation', 'GPS の観測時刻')}</dt><dd>{formatTime(details.assignment.observedAt, language(), timeZone) ?? '—'}</dd></div>
            {/if}
          {/if}
          <div><dt>{t('Stock display', '純正画面')}</dt><dd>{t('Check on the CGS2 directly', 'CGS2 の画面で確認してください')}</dd></div>
        </dl>
        <p class="hint">{t('Last seen records access to the independent API. The revision identifies the current saved location.', '最終アクセスは独立 API へのアクセスを記録します。リビジョンは現在の地点設定を示します。')}</p>
      </section>

      <section class="panel stack">
        <h2>{t('Outdoor forecast', '屋外予報')}</h2>
        <PreviewMetrics {details} />
      </section>
    </div>

    {#if !details.device.revokedAt}
      <div class="grid-two split">
        <section class="panel stack">
          <h2>{t('Location assignment', '地点の割り当て')}</h2>
          {#if locationsProblem}<p class="notice error" role="alert">{t(...locationsProblem)}</p>{/if}
          {#if assignmentProblem}<p class="notice warning" role="alert">{t(...assignmentProblem)}</p>{/if}
          {#if assignmentStatus}<p class="notice success" role="status">{t(...assignmentStatus)}</p>{/if}
          {#if locations.length}
            <form class="stack" onsubmit={assign}>
              <div class="field">
                <label for="saved-location">{t('Saved location', '保存地点')}</label>
                <select id="saved-location" bind:value={selected} disabled={loading || busy}>
                  <option value="">{t('Choose a location', '地点を選択')}</option>
                  {#each locations as location (location.id)}
                    <option value={location.id}>{location.label}</option>
                  {/each}
                </select>
              </div>
              {#if candidate}
                <p class="notice">
                  <strong>{candidate.label}</strong><br />
                  <span class="numeric">{candidate.latitude}, {candidate.longitude}</span> · {candidate.timezone}
                </p>
              {/if}
              <div class="actions">
                <button class="primary" type="submit" disabled={!candidate || busy || loading || !assignmentReady}>{t('Assign location', '地点を割り当て')}</button>
                <a class="inline-link" href="/locations">{t('Manage locations', '保存地点を管理')}</a>
              </div>
            </form>
          {:else}
            <p class="muted">{t('Save a location to assign it to this device.', 'このデバイスに割り当てる地点を保存してください。')}</p>
            <a class="inline-link" href="/locations">{t('Open saved locations', '保存地点を開く')}</a>
          {/if}
          {#if details.assignment}
            {@const current = details.assignment}
            <div class="actions">
              <button type="button" disabled={busy || loading || !assignmentReady} onclick={exportCurrentLocation}>
                {t('Export current location JSON', '割り当て地点のJSONをエクスポート')}
              </button>
              <button type="button" class="danger" disabled={busy || loading || !assignmentReady || pendingClear !== null}
                onclick={() => pendingClear = { label: current.location.label, revision: current.revision }}>
                {t('Clear assigned location', '地点の割り当てを解除')}
              </button>
            </div>
          {/if}
          {#if pendingClear}
            <section class="notice warning stack" aria-labelledby="location-clear-confirmation">
              <h3 id="location-clear-confirmation">{t('Clear assigned location?', '地点の割り当てを解除しますか？')}</h3>
              <p>{t(`Remove ${pendingClear.label} from this device?`, `「${pendingClear.label}」の割り当てをこの端末から解除しますか？`)}</p>
              <div class="actions">
                <button type="button" class="danger" disabled={busy || loading || !assignmentReady} onclick={clearAssignment}>
                  {t('Confirm removal', '解除する')}
                </button>
                <button type="button" onclick={() => pendingClear = null}>{t('Cancel', 'キャンセル')}</button>
              </div>
            </section>
          {/if}
        </section>

        <section class="panel stack">
          <h2>{t('Device name', 'デバイス名')}</h2>
          <form class="stack" onsubmit={rename}>
            <div class="field">
              <label for="rename-device">{t('Device name', 'デバイス名')}</label>
              <input id="rename-device" maxlength="128" required bind:value={label} readonly={busy}
                aria-invalid={nameProblem !== null} aria-describedby={nameProblem ? 'rename-error' : undefined} />
            </div>
            {#if nameProblem}<p id="rename-error" class="notice error" role="alert">{t(...nameProblem)}</p>{/if}
            {#if nameStatus}<p class="notice success" role="status">{t(...nameStatus)}</p>{/if}
            <div class="actions">
              <button type="submit" disabled={busy || loading || label.trim() === details.device.label}>{t('Save name', '名前を保存')}</button>
            </div>
          </form>
        </section>
      </div>

      <section class="panel stack">
        <h2>{t('Credentials', '資格情報')}</h2>
        <div class="credential-group">
          <div class="compact-stack">
            <h3>{t('Device token', 'デバイストークン')}</h3>
            <p class="muted">{t('Credential version', 'トークンのバージョン')} <span class="numeric">{details.device.tokenVersion}</span></p>
          </div>
          <button type="button" disabled={busy || issued !== null} onclick={() => confirmation = 'rotate'}>{t(...confirmations.rotate.title)}</button>
        </div>
        <div class="credential-group">
          <div class="compact-stack">
            <h3>{t('Vistink location sync', 'Vistink 地点同期')}</h3>
            <p class="muted">{details.device.syncTokenEnabled ? t('Sync token active', '同期トークンは有効') : t('Sync token inactive', '同期トークンは無効')}</p>
          </div>
          <div class="actions">
            <button type="button" disabled={busy || issued !== null} onclick={() => confirmation = 'issueSync'}>
              {details.device.syncTokenEnabled ? t('Rotate sync token', '同期トークンを再発行') : t('Create sync token', '同期トークンを作成')}
            </button>
            {#if details.device.syncTokenEnabled}
              <button type="button" disabled={busy} onclick={() => confirmation = 'revokeSync'}>{t(...confirmations.revokeSync.title)}</button>
            {/if}
          </div>
        </div>
        <div class="actions">
          <button type="button" class="danger" disabled={busy} onclick={() => confirmation = 'revokeDevice'}>{t(...confirmations.revokeDevice.title)}</button>
        </div>
        {#if confirmation}
          {@const action = confirmation}
          <section class="notice warning stack" aria-labelledby="credential-confirmation">
            <h3 id="credential-confirmation">{t(...confirmations[action].title)}</h3>
            <p>{t(...confirmations[action].description)}</p>
            <div class="actions">
              <button type="button" class={action.startsWith('revoke') ? 'danger' : 'primary'} disabled={busy}
                onclick={() => updateCredential(action)}>{t('Confirm', '実行する')}</button>
              <button type="button" disabled={busy} onclick={() => confirmation = null}>{t('Cancel', 'キャンセル')}</button>
            </div>
          </section>
        {/if}
        {#if credentialProblem}<p class="notice error" role="alert">{t(...credentialProblem)}</p>{/if}
        {#if credentialStatus}<p class="notice success" role="status">{t(...credentialStatus)}</p>{/if}
        {#if issued}<TokenPanel token={issued.token} kind={issued.kind} dismiss={() => issued = null} />{/if}
      </section>
    {/if}
  {:else}
    <button type="button" class="retry" onclick={refresh}>{t('Retry', '再試行')}</button>
  {/if}
</div>

<style>
  .credential-group { display: flex; flex-wrap: wrap; align-items: center; gap: .65rem 1rem; justify-content: space-between; padding-bottom: 1rem; border-bottom: 1px solid var(--line); }
  .retry { justify-self: start; }
</style>
