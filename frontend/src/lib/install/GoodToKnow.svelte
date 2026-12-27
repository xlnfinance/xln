<script lang="ts">
  import type { Snippet } from 'svelte';

  let { testnet, children }: { testnet: boolean | null; children?: Snippet } = $props();
</script>

<section class="site-wide more site-questions" aria-labelledby="questions-title">
  <h2 id="questions-title">Good to know</h2>
  <details>
    <summary>Which wallet should I use?</summary>
    <p>For a wallet you can reopen, type a name and a passphrase on the next screen and save a backup.{#if testnet} To try xln without a password, press <strong>More</strong>, then <strong>Open test wallet</strong>. Clearing browser data can erase that demo wallet.{/if}</p>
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
