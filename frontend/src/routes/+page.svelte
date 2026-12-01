<script lang="ts">
  import LandingPage from '../lib/components/Landing/LandingPage.svelte';
  import { browser } from '$app/env';
  import { resolveWalletShellUrl, savePreferredWalletShell, type WalletShellId } from '#lib/wallet-shells/registry.ts';

  const description = 'Move 51% of world value on bilateral accounts with signed state — instant payments, same-chain and cross-chain swaps, and lending on EVM and TRON.';

  function handleUnlock(shellId: WalletShellId = 'react') {
    if (browser) {
      localStorage.setItem('open', 'true');
      savePreferredWalletShell(shellId);
      window.location.assign(resolveWalletShellUrl(shellId, window.location.origin));
    }
  }
</script>

<svelte:head>
  <title>XLN — Move 51% of world value</title>
  <meta name="description" content={description} />

  <!-- Open Graph / Facebook -->
  <meta property="og:type" content="website" />
  <meta property="og:url" content="https://xln.finance/" />
  <meta property="og:title" content="XLN — Payments for AI agents" />
  <meta property="og:description" content={description} />
  <meta property="og:image" content="https://xln.finance/img/agent-payments-preview.jpg" />

  <!-- Twitter -->
  <meta property="twitter:card" content="summary_large_image" />
  <meta property="twitter:url" content="https://xln.finance/" />
  <meta property="twitter:title" content="XLN — Payments for AI agents" />
  <meta property="twitter:description" content={description} />
  <meta property="twitter:image" content="https://xln.finance/img/agent-payments-preview.jpg" />
  <meta property="twitter:site" content="@xlnfinance" />
</svelte:head>

<LandingPage onUnlock={handleUnlock} />

<style>
  :global(body) {
    margin: 0;
    padding: 0;
    font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    background: linear-gradient(135deg, #0a0a0a 0%, #1a1a1a 50%, #0f0f0f 100%);
    min-height: 100vh;
    color: #e8e8e8;
  }
</style>
