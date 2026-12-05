<script lang="ts">
  import '../app.css';
  import { page } from '$app/state';
  import { onMount } from 'svelte';
  import { setLanguageContext, type Language } from '#lib/i18n.js';
  import type { LayoutProps } from './$types';

  let { children }: LayoutProps = $props();
  let language = $state<Language>('en');
  let ready = $state(false);
  const t = (en: string, ja: string) => language === 'ja' ? ja : en;
  setLanguageContext({ language: () => language, t });

  onMount(() => {
    try {
      if (localStorage.getItem('airm-language') === 'ja') setLanguage('ja');
    } catch {
      // The console works with the default language when storage is unavailable.
    }
    ready = true;
  });

  function setLanguage(value: Language) {
    language = value;
    document.documentElement.lang = value;
    try {
      localStorage.setItem('airm-language', value);
    } catch {
      // Keep the preference for the current page.
    }
  }

  let pathname = $derived(page.url.pathname);
  let isConsole = $derived(page.route.id?.startsWith('/(console)') ?? false);
</script>

<a class="skip" href="#main">{t('Skip to content', '本文へ移動')}</a>
<header class="header">
  <div class="frame header-inner">
    <a class="brand" href="/" aria-label="AirM-Bridge">
      <span class="brand-mark" aria-hidden="true"><i></i><i></i><i></i></span>
      AirM<span>-Bridge</span>
    </a>
    <nav aria-label={t('Main navigation', 'メインナビゲーション')}>
      {#if isConsole}
        <a href="/devices" aria-current={pathname.startsWith('/devices') ? 'page' : undefined}>{t('Devices', 'デバイス')}</a>
        <a href="/locations" aria-current={pathname === '/locations' ? 'page' : undefined}>{t('Locations', '保存地点')}</a>
        <a href="/settings" aria-current={pathname === '/settings' ? 'page' : undefined}>{t('Settings', '設定')}</a>
      {:else}
        <a href="/" aria-current={pathname === '/' ? 'page' : undefined}>{t('Overview', '概要')}</a>
      {/if}
      <a href="/docs" aria-current={pathname === '/docs' ? 'page' : undefined}>{t('Guide', 'ガイド')}</a>
      {#if !isConsole}
        <a href="/login" aria-current={pathname === '/login' ? 'page' : undefined}>{t('Sign in', 'ログイン')}</a>
      {/if}
    </nav>
    <div class="language" aria-label={t('Language', '言語')} role="group">
      <button type="button" lang="en" onclick={() => setLanguage('en')} aria-pressed={language === 'en'} disabled={!ready}>EN</button>
      <button type="button" lang="ja" onclick={() => setLanguage('ja')} aria-pressed={language === 'ja'} disabled={!ready}>日本語</button>
    </div>
  </div>
</header>

<main id="main" class="frame main" tabindex="-1">
  {@render children()}
</main>

<footer class="footer">
  <div class="frame footer-inner">
    <span>AirM-Bridge</span>
    <span>{t('Unofficial CGS2 extension', 'CGS2 向けの非公式拡張')}</span>
  </div>
</footer>

<style>
  .frame { width: min(100% - 2rem, 73rem); margin-inline: auto; }
  .skip { position: fixed; top: -5rem; left: 1rem; z-index: 10; background: white; padding: .75rem; }
  .skip:focus { top: .5rem; }
  .header { background: var(--paper); border-bottom: 1px solid var(--line); }
  .header-inner { display: flex; gap: .35rem 1.5rem; align-items: center; flex-wrap: wrap; padding-block: .55rem; }
  .brand { display: inline-flex; gap: 0; align-items: center; min-height: 44px; color: var(--ink); font-weight: 800; text-decoration: none; letter-spacing: -.04em; font-size: 1.2rem; white-space: nowrap; }
  .brand > span:last-child { color: var(--blue); }
  .brand-mark { width: 30px; height: 30px; display: grid; place-content: center; gap: 3px; margin-right: .6rem; border-radius: 8px; background: var(--blue-dark); }
  .brand-mark i { display: block; height: 2px; width: 15px; background: #dceeff; border-radius: 99px; }
  .brand-mark i:nth-child(2) { width: 11px; margin-left: 4px; }
  .brand-mark i:nth-child(3) { width: 8px; margin-left: 7px; }
  nav { display: flex; gap: .125rem; flex-wrap: wrap; order: 3; width: 100%; }
  nav a { display: inline-flex; min-height: 44px; align-items: center; padding: .25rem .55rem; border-radius: 7px; text-decoration: none; color: var(--muted); font-size: .92rem; font-weight: 650; }
  nav a:hover, nav a[aria-current="page"] { color: var(--blue-dark); background: var(--blue-soft); }
  .language { display: flex; gap: .25rem; margin-left: auto; }
  .language button { font-size: .8rem; padding: .35rem .55rem; border-color: var(--line); }
  .language button[aria-pressed="true"] { background: var(--blue-soft); border-color: #8aa7c5; }
  .main { min-height: calc(100dvh - 10rem); padding-block: clamp(1.75rem, 4vw, 3rem) 3rem; }
  .footer { border-top: 1px solid var(--line); color: var(--muted); font-size: .875rem; }
  .footer-inner { display: flex; padding-block: 1.25rem; gap: .4rem 1.2rem; flex-wrap: wrap; }
  @media (min-width: 44rem) {
    .frame { width: min(100% - 3rem, 73rem); }
    nav { order: 0; width: auto; }
    nav a { padding-inline: .7rem; }
  }
</style>
