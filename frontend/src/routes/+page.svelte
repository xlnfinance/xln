<script lang="ts">
  import LandingPage from '../lib/components/Landing/LandingPage.svelte';
  import { browser } from '$app/env';
  import type { WalletShellId } from '#lib/wallet-shells/registry.ts';

  const description = 'A wallet for instant payments and swaps. The keys stay with you. Install the testnet from the console, as a desktop application or open it in the browser.';

  async function handleUnlock(shellId: WalletShellId = 'react') {
    if (browser) {
      // Loaded with the click: its chunk carries wallet code that this page does not need.
      const { resolveWalletShellUrl, savePreferredWalletShell } = await import('#lib/wallet-shells/registry.ts');
      localStorage.setItem('open', 'true');
      savePreferredWalletShell(shellId);
      window.location.assign(resolveWalletShellUrl(shellId, window.location.origin));
    }
  }
</script>

<svelte:head>
  <title>xln: a wallet for instant payments and swaps</title>
  <meta name="description" content={description} />

  <!-- Open Graph / Facebook -->
  <meta property="og:type" content="website" />
  <meta property="og:url" content="https://xln.finance/" />
  <meta property="og:title" content="xln: a wallet for instant payments and swaps" />
  <meta property="og:description" content={description} />
  <meta property="og:image" content="https://xln.finance/img/agent-payments-preview.jpg" />

  <!-- Twitter -->
  <meta property="twitter:card" content="summary_large_image" />
  <meta property="twitter:url" content="https://xln.finance/" />
  <meta property="twitter:title" content="xln: a wallet for instant payments and swaps" />
  <meta property="twitter:description" content={description} />
  <meta property="twitter:image" content="https://xln.finance/img/agent-payments-preview.jpg" />
  <meta property="twitter:site" content="@xlnfinance" />
</svelte:head>

<LandingPage onUnlock={handleUnlock} />
