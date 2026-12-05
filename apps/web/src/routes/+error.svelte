<script lang="ts">
  import { page } from '$app/state';
  import { useLanguage } from '#lib/i18n.js';

  const { t } = useLanguage();
</script>

<svelte:head><title>{t('Page unavailable', 'ページを表示できません')} · AirM-Bridge</title></svelte:head>

<div class="page-head">
  <h1>{page.status === 404 ? t('Page unavailable', 'ページが見つかりません') : t('Unable to load this page', 'ページを読み込めませんでした')}</h1>
</div>
<a class="button" href="/">{t('Back to overview', '概要に戻る')}</a>
