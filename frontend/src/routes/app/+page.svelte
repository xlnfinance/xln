<script lang="ts">
  import { browser } from '$app/env';
  import { page } from '$app/state';
  import View from '#lib/view/View.svelte';
  import { appState } from '#lib/stores/appStateStore.ts';
  import {
    WALLET_RUNTIME_BRIDGE,
    resolveWalletShellUrl,
    savePreferredWalletShell,
  } from '#lib/wallet-shells/registry.ts';

  let embedMode = $derived(
    browser && (page.url.searchParams.get('embed') === '1' || page.url.searchParams.has('e'))
  );

  function openFlagshipReact(event: MouseEvent): void {
    event.preventDefault();
    savePreferredWalletShell('react');
    window.location.assign(resolveWalletShellUrl('react', window.location.origin));
  }
</script>

{#if !embedMode}
  <nav class="svelte-shell-bar" aria-label="Wallet shell switcher" data-testid="svelte-shell-bar" data-bridge-version={WALLET_RUNTIME_BRIDGE.version}>
    <a class="svelte-shell-home" href="/">xln</a>
    <span class="svelte-shell-meta">Shared Runtime · Classic Shell (Svelte)</span>
    <div class="svelte-shell-actions">
      <a class="svelte-shell-link primary" href="/ui/" onclick={openFlagshipReact} data-testid="shell-switch-react">Flagship UI (React) ↗</a>
      <span class="svelte-shell-pill active" aria-current="page">Svelte</span>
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

<style>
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
    align-items: center;
    gap: 8px;
  }
  .svelte-shell-link {
    padding: 3px 10px;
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
