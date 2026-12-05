<script lang="ts">
  import { useLanguage } from '#lib/i18n.js';

  let { token, kind, dismiss }: { token: string; kind: 'device' | 'sync'; dismiss: () => void } = $props();
  const { t } = useLanguage();
  let copied = $state<boolean | null>(null);

  async function copy() {
    try {
      await navigator.clipboard.writeText(token);
      copied = true;
    } catch {
      copied = false;
    }
  }
</script>

<section class="notice stack" aria-labelledby="issued-credential">
  <h2 id="issued-credential">{kind === 'sync' ? t('New location sync token', '新しい地点同期トークン') : t('New device token', '新しいデバイストークン')}</h2>
  <p>{t('Store this token securely now. It is displayed only once.', 'このトークンを安全に保管してください。表示は今回限りです。')}</p>
  <code>{token}</code>
  <div class="actions">
    <button type="button" onclick={copy}>{t('Copy token', 'トークンをコピー')}</button>
    <button type="button" onclick={dismiss}>{t('Close token', 'トークンを閉じる')}</button>
  </div>
  {#if copied !== null}
    <p role="status">{copied ? t('Token copied.', 'トークンをコピーしました。') : t('Copy is unavailable. Select the token text and copy it manually.', '自動コピーを利用できません。トークンを選択してコピーしてください。')}</p>
  {/if}
</section>

<style>
  code { display: block; padding: .7rem; border: 1px solid #bacce1; border-radius: 7px; background: white; user-select: all; }
</style>
