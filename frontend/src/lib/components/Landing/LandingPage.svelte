<script lang="ts">
  import { onMount } from 'svelte';
  import { VALUELESS_CHAIN_IDS } from '@xln/core/jurisdiction/adapter/chain-ids';
  import './landing-page.css';
  import InstallOptions from '#lib/install/InstallOptions.svelte';
  import { readJsonUnknown, requireUnknownRecord } from '#lib/utils/boundary/index.ts';
  import type { WalletShellId } from '#lib/wallet-shells/registry.ts';
  import SiteFooter from './SiteFooter.svelte';
  import SiteHeader from './SiteHeader.svelte';
  import type { SiteTheme } from './theme.ts';

  let { onUnlock }: { onUnlock: (shell?: WalletShellId) => void } = $props();
  let theme = $state<SiteTheme>('light');
  /** Null until the server has named its networks. Texts about test money keep their place meanwhile, but nobody sees them. */
  let testnet = $state<boolean | null>(null);

  onMount(() => {
    void readNetwork();
  });

  async function readNetwork(): Promise<void> {
    try {
      const response = await fetch('/api/jurisdictions', { cache: 'no-store', signal: AbortSignal.timeout(8_000) });
      if (!response.ok) throw new Error('SITE_NETWORKS_UNAVAILABLE');
      const payload = requireUnknownRecord(await readJsonUnknown(response), 'SITE_NETWORKS_INVALID');
      const chainIds = Object.values(requireUnknownRecord(payload['jurisdictions'], 'SITE_NETWORKS_INVALID'))
        .map(entry => requireUnknownRecord(entry, 'SITE_NETWORK_INVALID')['chainId']);
      testnet = chainIds.length > 0 && chainIds.every(id => typeof id === 'number' && VALUELESS_CHAIN_IDS.has(id));
    } catch {
      // Without an answer the page promises no test money.
      testnet = false;
    }
  }
</script>

<div class="site landing" lang="en">
  <SiteHeader bind:theme />

  <main id="content">
    <section class="hero site-wide" aria-labelledby="title">
      <div class="hero-words">
        <h1 id="title">xln is a wallet for instant payments and swaps. The keys stay with you.</h1>
        <div>
          <p>A payment is a signature between you and a hub, so it does not wait for the network. If a hub stops answering, your last signed state pays out what is secured to you.</p>
          <div class="hero-actions">
            <a class="site-button" href="#install">Install testnet</a>
            <button type="button" class="site-quiet" data-testid="landing-open-react" aria-describedby={testnet ? 'testnet-start first-steps' : 'first-steps'} onclick={() => onUnlock('react')}>{testnet ? 'Open test wallet' : 'Open wallet'}</button>
          </div>
          {#if testnet !== false}<p class="hero-note" class:unknown={testnet === null} id="testnet-start">Testnet. Test funds have no real value.</p>{/if}
        </div>
      </div>
      <figure class="shot">
        {#key theme}
          <img
            src="/img/home-{theme}-1200.webp"
            srcset="/img/home-{theme}-1200.webp 1200w, /img/home-{theme}-2400.webp 2400w"
            sizes="(max-width: 640px) 760px, (max-width: 1304px) calc(100vw - 64px), 1240px"
            width="2400"
            height="1468"
            fetchpriority="high"
            alt="Home of the xln wallet with sample data: total balance, Accounts with two hubs, reserve, and bars that show where the money is"
          />
        {/key}
      </figure>
    </section>

    <section class="block site-wide" id="install" aria-labelledby="install-title">
      <h2 id="install-title">Install testnet</h2>
      <InstallOptions />
    </section>

    <section class="block site-wide first" aria-labelledby="first-title">
      <h2 id="first-title">Your first payment</h2>
      <ol id="first-steps" class:unknown={testnet === null}>
        <li class="site-card"><h3>Open a wallet</h3><p>{#if testnet !== false}Choose <strong>Open test wallet</strong> for a demo without a password, or <strong>Create a wallet</strong> to come back with a passphrase.{:else}Choose <strong>Create a wallet</strong>. Its name and passphrase bring you back to it.{/if}</p></li>
        {#if testnet !== false}<li class="site-card"><h3>Take test money</h3><p>On Home, press <strong>Get 100 test USDC</strong>.</p></li>{/if}
        <li class="site-card"><h3>Pay</h3><p>Press <strong>Pay</strong>, scan a friend’s QR code and check the recipient, amount and fee before you send.</p></li>
      </ol>
    </section>

    <section class="block site-wide bars" aria-labelledby="bars-title">
      <div>
        <h2 id="bars-title">Every balance shows what it rests on</h2>
        <p>The bar beside an amount is drawn to one ruler on the whole screen. Its colour says what happens to the money if the hub disappears.</p>
      </div>
      <div class="site-card">
        <div class="bar" aria-hidden="true"><i></i><i></i><i></i></div>
        <dl>
          <div><dt>Secured</dt><dd>Locked in the contract for this Account. You can take it out without the hub.</dd></div>
          <div><dt>Promised</dt><dd>The hub owes it to you. You decide how much you trust it with.</dd></div>
          <div><dt>You owe</dt><dd>What you have borrowed from the other side.</dd></div>
        </dl>
      </div>
    </section>

    <section class="block site-wide more site-questions" aria-labelledby="more-title">
      <h2 id="more-title">Good to know</h2>
      <details>
        <summary>Which wallet should I use?</summary>
        <p>{#if testnet}Choose <strong>Open test wallet</strong> to try xln. Clearing browser data can erase the demo wallet. {/if}For a wallet you can reopen with a passphrase, choose <strong>Create a wallet</strong> on the next screen and save a backup.</p>
      </details>
      <details>
        <summary>How do I receive money or swap tokens?</summary>
        <p>Press <strong>Receive</strong> in your wallet to show a payment QR code. To trade from your wallet, press <strong>Swap</strong>, choose two tokens and check how much you’ll receive after fees.</p>
        <p><strong>Exchange</strong> has a separate balance. Log in with your wallet, deposit funds, then trade. Withdraw to move funds back to your wallet.</p>
      </details>
      <details>
        <summary>How xln works, with formulas</summary>
        <div class="bound">
          <h3>The reserve and credit bound: −L<sub>L</sub> ≤ Δ ≤ C + L<sub>R</sub></h3>
          <dl>
            <div><dt>−L<sub>L</sub></dt><dd>Right lends to Left</dd></div>
            <div><dt>0 ≤ Δ ≤ C ($12,000)</dt><dd>Locked 2-of-2 collateral, exit within the response window</dd></div>
            <div><dt>+L<sub>R</sub> ($2,000)</dt><dd>Credit you grant the hub: receive without pre-funding</dd></div>
            <div><dt>1 round trip per hop</dt><dd>Co-signed bilateral frame updates with no work for unrelated nodes</dd></div>
            <div><dt>$20k net, $500k gross</dt><dd>Netting inside one batch: $480k inflow offsets $500k outflow</dd></div>
            <div><dt>$12,500 paid, $1,500 queued</dt><dd>Example dispute over $14k. Collateral covers $12k and available reserves cover $500. The remaining $1,500 is not guaranteed.</dd></div>
          </dl>
          <h3>Parts</h3>
          <dl>
            <div><dt>Routed payments (Paybook)</dt><dd>Onion-encrypted HTLC transfers across hubs in O(hops) bilateral frames unlocked by one preimage.</dd></div>
            <div><dt>Swaps in one network and across networks (Orderbook)</dt><dd>Price-time matching inside one Jurisdiction and Ethereum ↔ TRON partial fills via HashLadder.</dd></div>
            <div><dt>Credit and term loans (Lendbook)</dt><dd>Separate saver and borrower Clauses with integer interest accrual frozen at dispute start.</dd></div>
            <div><dt>Unilateral exit</dt><dd>Exit on-chain with your co-signed state proof. A Watchtower can dispute for you without holding custody.</dd></div>
          </dl>
          <h3>Architecture and specifications</h3>
          <ul>
            {#each PAPERS as [doc, name, about]}
              <li><a href="/docs?doc={encodeURIComponent(doc)}"><strong>{name}</strong><span>{about}</span></a></li>
            {/each}
          </ul>
        </div>
      </details>
    </section>
  </main>

  <SiteFooter />
</div>

<script module lang="ts">
  const PAPERS = [
    ['intro', '5-minute overview', 'What xln is, before the details'],
    ['core/uft', 'Unified Financial Theory', 'J / E / A decomposition, finality boundaries, and secured vs. unsecured slices'],
    ['core/jea-machines', 'J / E / A Machines', 'Central banks, RTGS, CSDs, blockchains, hubs, and bilateral accounts'],
    ['core/invariant', 'RCPAN Invariant', 'Int512 / Int768 domain bounds, unilateral R2C, and the Unilateral Exit Theorem'],
    ['core/clauses-and-books', 'Clauses & Books', 'WideMath.fill, SwapFill, Entity Books, and resting-order option bounds'],
    ['core/rjea-architecture', 'R → E → A → J Cascade', 'Three-stage Runtime transitions, WAL commit, and external finality'],
    ['glossary', 'Glossary', 'TradFi ↔ DeFi ↔ UFT term mapping and state-machine vocabulary'],
  ] as const;
</script>
