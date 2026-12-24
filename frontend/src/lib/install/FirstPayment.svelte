<script lang="ts">
  import type { Snippet } from 'svelte';

  /** Null until the server has named its networks. Texts about test money keep their place meanwhile, but nobody sees them. */
  let { testnet, children }: { testnet: boolean | null; children?: Snippet } = $props();
</script>

<section class="site-wide first" aria-labelledby="first-title">
  <h2 id="first-title">Your first payment</h2>
  <ol id="first-steps" class:unknown={testnet === null}>
    <li class="site-card"><h3>Open a wallet</h3><p>{#if testnet !== false}Choose <strong>Open test wallet</strong> for a demo without a password, or <strong>Create a wallet</strong> to come back with a passphrase.{:else}Choose <strong>Create a wallet</strong>. Its name and passphrase bring you back to it.{/if}</p></li>
    {#if testnet !== false}<li class="site-card"><h3>Take test money</h3><p>On Home, press <strong>Get 100 test USDC</strong>.</p></li>{/if}
    <li class="site-card"><h3>Pay</h3><p>Press <strong>Pay</strong>, scan a friend’s QR code and check the recipient, amount and fee before you send.</p></li>
  </ol>
</section>

<section class="site-wide bars" aria-labelledby="bars-title">
  <div>
    <h2 id="bars-title">Every balance shows what it rests on</h2>
    <p>The bar beside an amount is drawn to one ruler on the whole screen. Its colour says what happens to the money if the hub disappears.</p>
  </div>
  <div class="site-card">
    <div class="bar" aria-hidden="true"><i></i><i></i><i></i></div>
    <dl>
      <div><dt>Collateralized</dt><dd>Locked in the contract for this Account. You can take it out without the hub.</dd></div>
      <div><dt>Unsecured</dt><dd>The hub owes it to you, and nothing is locked for it. You decide how much you trust it with.</dd></div>
      <div><dt>You owe</dt><dd>What you have borrowed from the other side.</dd></div>
    </dl>
  </div>
</section>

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

  .bars h2 {
    margin-bottom: 0;
  }

  .first ol {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 16px;
    padding: 0;
    list-style: none;
  }

  .first li {
    padding: 24px;
  }

  .first p {
    margin-top: 8px;
    color: var(--ink-2);
  }

  .bars {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.6fr);
    gap: 32px 64px;
    align-items: center;
  }

  .bars p {
    margin-top: 16px;
    color: var(--ink-2);
    font-size: 17px;
  }

  .bars > .site-card {
    padding: 32px;
  }

  /* The value bar of the wallet: a tick for every small step, a long one for every tenth. */
  .bar {
    position: relative;
    display: grid;
    grid-template-columns: 62fr 25fr 13fr;
    height: 44px;
    overflow: hidden;
    border-radius: 6px;
  }

  .bar i:nth-child(1) { background: var(--own); }
  .bar i:nth-child(2) { background: var(--promise); }
  .bar i:nth-child(3) { background: var(--owe); }

  .bar::after {
    content: '';
    position: absolute;
    inset: 0;
    background:
      repeating-linear-gradient(90deg, transparent 0 118px, var(--tick) 118px 120px) bottom / 100% 24px no-repeat,
      repeating-linear-gradient(90deg, transparent 0 11px, var(--tick) 11px 12px) bottom / 100% 10px no-repeat;
  }

  .bars dl {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 24px;
    margin: 24px 0 0;
  }

  .bars dt {
    display: flex;
    align-items: center;
    gap: 8px;
    font-weight: 600;
  }

  .bars dt::before {
    content: '';
    width: 12px;
    height: 12px;
    border-radius: 3px;
    background: var(--own);
  }

  .bars div:nth-child(2) > dt::before { background: var(--promise); }
  .bars div:nth-child(3) > dt::before { background: var(--owe); }

  .bars dd {
    margin: 6px 0 0;
    color: var(--ink-2);
    font-size: 15px;
  }

  .more > details > p {
    max-width: 72ch;
    padding-bottom: 20px;
    color: var(--ink-2);
  }

  @media (max-width: 900px) {
    .bars,
    .first ol {
      grid-template-columns: minmax(0, 1fr);
    }
  }

  @media (max-width: 640px) {
    .bars > .site-card {
      padding: 20px;
    }

    .bars dl {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
