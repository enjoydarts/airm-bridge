<script lang="ts">
  import { goto } from '$app/navigation';
  import { onMount } from 'svelte';
  import { useLanguage, type Localized } from '#lib/i18n.js';
  import { isStatus, management, requestMessage } from '#lib/management.js';

  const { t } = useLanguage();
  let token = $state('');
  let ready = $state(false);
  let busy = $state(false);
  let problem = $state<Localized | null>(null);
  onMount(() => { ready = true; });

  async function signIn(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    const credential = token.trim();
    token = '';
    problem = null;
    if (!/^[0-9a-f]{64}$/u.test(credential)) {
      problem = ['Enter the 64-character administrator token.', '64 文字の管理者トークンを入力してください。'];
      return;
    }

    busy = true;
    try {
      await management.signIn(credential);
      await goto('/devices', { replace: true });
    } catch (error) {
      problem = isStatus(error, 401)
        ? ['The administrator token was rejected.', '管理者トークンを確認してください。']
        : requestMessage(error);
    } finally {
      busy = false;
    }
  }
</script>

<svelte:head><title>{t('Sign in', 'ログイン')} · AirM-Bridge</title></svelte:head>

<section class="panel sign-in stack">
  <div class="compact-stack">
    <h1>{t('Sign in', 'ログイン')}</h1>
    <p class="muted">{t('Use the administrator token configured for this console.', 'このコンソールに設定された管理者トークンを使用してください。')}</p>
  </div>
  <form class="stack" method="post" action="/api/v1/session" onsubmit={signIn}>
    <div class="field">
      <label for="admin-token">{t('Administrator token', '管理者トークン')}</label>
      <input id="admin-token" name="token" type="password" autocomplete="current-password" autocapitalize="off"
        spellcheck="false" required bind:value={token} disabled={!ready || busy}
        aria-invalid={problem !== null} aria-describedby={problem ? 'login-error' : undefined} />
      {#if problem}<p id="login-error" class="field-error" role="alert">{t(...problem)}</p>{/if}
    </div>
    <div class="actions">
      <button class="primary" type="submit" disabled={!ready || busy}>{busy ? t('Signing in…', 'ログイン中…') : t('Sign in', 'ログイン')}</button>
      <a class="inline-link" href="/docs">{t('Setup guide', '導入ガイド')}</a>
    </div>
  </form>
</section>

<style>
  .sign-in { max-width: 34rem; margin: clamp(.5rem, 4vw, 2rem) auto; padding: clamp(1.3rem, 5vw, 2.5rem); }
</style>
