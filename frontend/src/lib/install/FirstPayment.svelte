<script lang="ts">
  /** Null until the server has named its networks. Texts about test money keep their place meanwhile, but nobody sees them. */
  let { testnet }: { testnet: boolean | null } = $props();
</script>

<section class="site-wide first" aria-labelledby="first-title">
  <h2 id="first-title">Try it on the testnet</h2>
  <ol id="first-steps" class:unknown={testnet === null}>
    <li class="site-card"><h3>Open a wallet</h3><p>{#if testnet !== false}Choose <strong>Open test wallet</strong> for a demo without a password, or <strong>Create a wallet</strong> to come back with a passphrase.{:else}Choose <strong>Create a wallet</strong>. Its name and passphrase bring you back to it.{/if}</p></li>
    {#if testnet !== false}<li class="site-card"><h3>Take test money</h3><p>On Home, press <strong>Get 100 test USDC</strong>.</p></li>{/if}
    <li class="site-card"><h3>Pay</h3><p>Press <strong>Pay</strong>, scan a friend’s QR code and check the recipient, amount and fee before you send.</p></li>
  </ol>
</section>

<style>
  section {
    padding-top: clamp(64px, 7vw, 104px);
  }

  section > h2 {
    margin-bottom: 28px;
  }

  ol {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 16px;
    padding: 0;
    list-style: none;
  }

  li {
    padding: 24px;
  }

  li > p {
    margin-top: 8px;
    color: var(--ink-2);
  }

  @media (max-width: 900px) {
    ol {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
