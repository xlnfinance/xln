<script lang="ts">
  import LandingPage from '../lib/components/Landing/LandingPage.svelte';
  import { browser } from '$app/env';
  import { resolveWalletShellUrl, savePreferredWalletShell, type WalletShellId } from '#lib/wallet-shells/registry.ts';

  const description = 'Unified Financial Theory (J/E/A): bilateral accounts backed by on-chain collateral and bounded credit on EVM and native TRON.';

  function handleUnlock(shellId: WalletShellId = 'react') {
    if (browser) {
      localStorage.setItem('open', 'true');
      savePreferredWalletShell(shellId);
      window.location.assign(resolveWalletShellUrl(shellId, window.location.origin));
    }
  }
</script>

<svelte:head>
  <title>xln — Provable Bilateral Finance (J / E / A)</title>
  <meta name="description" content={description} />

  <!-- Open Graph / Facebook -->
  <meta property="og:type" content="website" />
  <meta property="og:url" content="https://xln.finance/" />
  <meta property="og:title" content="xln — Provable Bilateral Finance (UFT)" />
  <meta property="og:description" content={description} />
  <meta property="og:image" content="https://xln.finance/img/agent-payments-preview.jpg" />

  <!-- Twitter -->
  <meta property="twitter:card" content="summary_large_image" />
  <meta property="twitter:url" content="https://xln.finance/" />
  <meta property="twitter:title" content="xln — Provable Bilateral Finance (UFT)" />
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
    background: #ffffff;
    min-height: 100vh;
    color: #0a0a0b;
  }
</style>
