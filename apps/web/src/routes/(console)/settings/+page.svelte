<script lang="ts">
  import { goto } from '$app/navigation';
  import { onMount } from 'svelte';
  import { useLanguage, type Localized } from '#lib/i18n.js';
  import { consoleError, management, requestMessage } from '#lib/management.js';

  const { t } = useLanguage();
  let access = $state<'loading' | 'active' | 'unavailable'>('loading');
  let health = $state<'loading' | 'healthy' | 'unavailable'>('loading');
  let accessProblem = $state<Localized | null>(null);
  let signOutProblem = $state<Localized | null>(null);
  let signingOut = $state(false);

  onMount(() => { void refresh(); });

  async function checkAccess() {
    try {
      await management.listDevices();
      access = 'active';
    } catch (error) {
      access = 'unavailable';
      accessProblem = consoleError(error);
    }
  }

  async function checkHealth() {
    try {
      const result = await management.health();
      health = result.status === 'ok' ? 'healthy' : 'unavailable';
    } catch {
      health = 'unavailable';
    }
  }

  async function refresh() {
    health = access = 'loading';
    accessProblem = null;
    await Promise.all([checkAccess(), checkHealth()]);
  }

  async function signOut() {
    signingOut = true;
    signOutProblem = null;
    try {
      await management.signOut();
      await goto('/login', { replace: true });
    } catch (error) {
      signOutProblem = requestMessage(error);
    } finally {
      signingOut = false;
    }
  }
</script>

<svelte:head><title>{t('Settings', '設定')} · AirM-Bridge</title></svelte:head>

<div class="page-head">
  <h1>{t('Settings', '設定')}</h1>
  <p>{t('Check management service health and manage the administrator session.', '管理サービスの稼働状態を確認し、管理者セッションを管理します。')}</p>
</div>

<div class="grid-two">
  <section class="panel stack">
    <div class="section-head">
      <h2>{t('Service status', 'サービスの状態')}</h2>
      <button type="button" onclick={refresh} disabled={health === 'loading' || access === 'loading'}>{t('Check again', '再確認')}</button>
    </div>
    <p role="status" class={['status-label', health === 'healthy' && 'good', health === 'unavailable' && 'bad']}>
      {health === 'loading' ? t('Checking service…', 'サービスを確認中…')
        : health === 'healthy' ? t('Management API responding', '管理 API が応答しています')
        : t('Management API unavailable', '管理 API を利用できません')}
    </p>
    <p class="hint">{t('This checks the console’s API endpoint. Forecast availability is shown on each device page.', 'コンソールの API を確認します。予報の取得状態は各デバイスの画面に表示されます。')}</p>
  </section>

  <section class="panel stack">
    <h2>{t('Administrator session', '管理者セッション')}</h2>
    <p role="status" class={['status-label', access === 'active' && 'good', access === 'unavailable' && 'bad']}>
      {access === 'loading' ? t('Checking session…', 'セッションを確認中…')
        : access === 'active' ? t('Signed in', 'ログイン済み') : t('Session access unavailable', 'セッションにアクセスできません')}
    </p>
    {#if accessProblem}<p class="notice error" role="alert">{t(...accessProblem)}</p>{/if}
    {#if signOutProblem}<p class="notice error" role="alert">{t(...signOutProblem)}</p>{/if}
    <div class="actions">
      <button type="button" onclick={signOut} disabled={signingOut}>{signingOut ? t('Signing out…', 'ログアウト中…') : t('Sign out', 'ログアウト')}</button>
    </div>
  </section>

  <section class="panel stack">
    <h2>{t('Location data', '地点データ')}</h2>
    <p>{t('From Locations, you can export or delete saved places. A synced location retains the latest assignment for the device.', '保存地点の画面から、地点をエクスポートまたは削除できます。同期した地点は、デバイスの最新の割り当てとして保存されます。')}</p>
    <a class="inline-link" href="/locations">{t('Manage saved locations', '保存地点を管理')}</a>
  </section>
</div>
