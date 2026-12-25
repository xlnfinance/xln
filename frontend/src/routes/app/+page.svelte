<script lang="ts">
  import { browser } from '$app/env';
  import { page } from '$app/state';
  import View from '#lib/view/View.svelte';
  import { appState } from '#lib/stores/appStateStore.ts';
  import { openSkinEditor } from '#lib/wallet-shells/skin-editor.ts';
  import {
    WALLET_RUNTIME_BRIDGE,
    WALLET_SHELLS,
    savePreferredWalletShell,
  } from '#lib/wallet-shells/registry.ts';

  let embedMode = $derived(
    browser && (page.url.searchParams.get('embed') === '1' || page.url.searchParams.has('e'))
  );
  // Owner ruling (2026-12-26): retire the Svelte wallet shell in favor of unified
  // React `/ui/`, while keeping `?observer=1`, `?locktest=1`, and `?embed=1` active
  // until the observer Playwright specs migrate to `/ui/`.
  let legacyToolMode = $derived(
    embedMode ||
      (browser &&
        (page.url.searchParams.get('observer') === '1' ||
          page.url.searchParams.get('locktest') === '1'))
  );
  let redirectingToReact = $derived(browser && !legacyToolMode);

  $effect(() => {
    if (redirectingToReact) {
      window.location.replace(`/ui/${window.location.search}${window.location.hash}`);
    }
  });

  const WEB_BANNER_DISMISS_KEY = 'xln-web-security-banner-dismissed';
  let webBannerDismissed = $state(
    !browser ||
      'xlnDesktop' in window ||
      (() => {
        try {
          return localStorage.getItem(WEB_BANNER_DISMISS_KEY) === '1';
        } catch {
          return false;
        }
      })()
  );

  function dismissWebBanner(): void {
    webBannerDismissed = true;
    try {
      localStorage.setItem(WEB_BANNER_DISMISS_KEY, '1');
    } catch {
      // Ignore private-mode storage restrictions.
    }
  }

</script>

{#if redirectingToReact}
  <main style="padding: 32px; font-family: system-ui, sans-serif;">
    <p>Redirecting to the Xln wallet at <a href="/ui/">/ui/</a>…</p>
  </main>
{:else}
{#if !embedMode}
  {#if !webBannerDismissed}
    <aside class="svelte-web-sec-banner" aria-label="Web wallet security notice" data-testid="web-security-banner">
      <span>
        <strong>Web preview:</strong> browser crypto is less secure than a native app. For real funds, use
        <a href="/status#desktop">xln Desktop (macOS / Windows / Linux)</a>.
      </span>
      <button type="button" class="svelte-web-sec-close" onclick={dismissWebBanner} aria-label="Dismiss web security notice">✕</button>
    </aside>
  {/if}
  <nav class="svelte-shell-bar" aria-label="Wallet shell switcher" data-testid="svelte-shell-bar" data-bridge-version={WALLET_RUNTIME_BRIDGE.version}>
    <a class="svelte-shell-home" href="/">xln</a>
    <span class="svelte-shell-meta">Shared Runtime · Observer View (Legacy)</span>
    <div class="svelte-shell-actions">
      {#each WALLET_SHELLS.filter(shell => shell.framework === 'React') as shell (shell.id)}
        <a class="svelte-shell-link" href={shell.path} data-sveltekit-reload onclick={() => savePreferredWalletShell(shell.id)} data-testid={`shell-switch-${shell.id}`}>{shell.name} ↗</a>
      {/each}
      <span class="svelte-shell-pill active" aria-current="page">Svelte</span>
      <button type="button" class="svelte-shell-link" data-testid="wallet-skins" aria-haspopup="dialog" onclick={openSkinEditor}>Wallet skins</button>
    </div>
  </nav>
{/if}

<View
  layout="default"
  networkMode="simnet"
  {embedMode}
  userMode={!embedMode && page.url.searchParams.get('observer') !== '1'}
  requestedPanelId={$appState.requestedDockPanel}
/>
{/if}

<style>
  .svelte-web-sec-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 6px 14px;
    background: rgba(251, 191, 36, 0.1);
    border-bottom: 1px solid rgba(251, 191, 36, 0.25);
    color: #fde68a;
    font-size: 12px;
  }
  .svelte-web-sec-banner a {
    color: #6ee7b7;
    font-weight: 600;
    text-decoration: underline;
  }
  .svelte-web-sec-close {
    background: transparent;
    border: 1px solid rgba(255, 255, 255, 0.2);
    border-radius: 6px;
    color: #f8fafc;
    cursor: pointer;
    padding: 1px 7px;
    font-size: 11px;
  }
  .svelte-shell-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 6px 14px;
    background: var(--theme-surface, #111512);
    border-bottom: 1px solid var(--theme-border, #262e28);
    font-size: 12px;
    color: var(--theme-text-secondary, #a1aca3);
  }
  .svelte-shell-home {
    font-weight: 700;
    color: var(--theme-text-primary, #f1f3e9);
    text-decoration: none;
    letter-spacing: -0.04em;
  }
  .svelte-shell-meta {
    font-size: 11px;
    opacity: 0.85;
  }
  .svelte-shell-actions {
    display: inline-flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    align-items: center;
    gap: 8px;
  }
  .svelte-shell-link {
    padding: 3px 10px;
    background: transparent;
    cursor: pointer;
    border-radius: 999px;
    border: 1px solid var(--theme-border, #354038);
    color: var(--theme-text-primary, #f1f3e9);
    text-decoration: none;
    font-size: 11px;
    font-weight: 600;
  }
  .svelte-shell-link:hover {
    border-color: #b8e892;
    color: #b8e892;
  }
  .svelte-shell-pill.active {
    padding: 3px 9px;
    border-radius: 999px;
    background: rgba(184, 232, 146, 0.14);
    color: #b8e892;
    font-size: 11px;
    font-weight: 600;
  }
  @media (max-width: 640px) {
    .svelte-shell-meta {
      display: none;
    }
  }
</style>
