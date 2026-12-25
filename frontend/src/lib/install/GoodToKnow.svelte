<script lang="ts">
  import type { Snippet } from 'svelte';

  let { testnet, children }: { testnet: boolean | null; children?: Snippet } = $props();
</script>

<section class="site-wide more site-questions" aria-labelledby="questions-title">
  <h2 id="questions-title">Good to know</h2>
  <details>
    <summary>Which wallet should I use?</summary>
    <p>{#if testnet}Choose <strong>Open test wallet</strong> to try xln. Clearing browser data can erase the demo wallet. {/if}For a wallet you can reopen with a passphrase, choose <strong>Create a wallet</strong> on the next screen and save a backup.</p>
  </details>
  <details>
    <summary>How do I receive money or swap tokens?</summary>
    <p>Press <strong>Receive</strong> in your wallet to show a payment QR code. To trade from your wallet, press <strong>Swap</strong>, choose two tokens and check how much you’ll receive after fees.</p>
    <p><strong>Exchange</strong> has a separate balance. Log in with your wallet, deposit funds, then trade. Withdraw to move funds back to your wallet.</p>
  </details>
  {@render children?.()}
</section>

<style>
  section {
    padding-top: clamp(64px, 7vw, 104px);
  }

  section > h2 {
    margin-bottom: 28px;
  }

  details > p {
    max-width: 72ch;
    padding-bottom: 20px;
    color: var(--ink-2);
  }
</style>
