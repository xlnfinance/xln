<script lang="ts">
  import './landing-page.css';
  import { getContext } from 'svelte';
  import type { Readable } from 'svelte/store';
  import { type WalletShellId } from '#lib/wallet-shells/registry.ts';

  export let onUnlock: (shell?: WalletShellId) => void;
  const testnet = getContext<Readable<boolean>>('xln-testnet');
</script>

<div class="xln-minimal" lang="en">
  <div class="grid-frame">
    <section class="hero-band" aria-labelledby="agent-title">
      <p class="mono-kicker">XLN · {$testnet ? 'TESTNET' : 'WALLET'}</p>
      <h1 id="agent-title">Pay a friend or swap tokens.</h1>
      <p class="hero-lead" id="testnet-start">
        {#if $testnet}
          On the next screen, choose <strong>Open test wallet</strong> for a demo without a password.
          Then tap <strong>Get 100 test USDC</strong> on Home. Test funds have no real value.
        {:else}
          Send a payment, share a QR code or exchange tokens. Check the network in your wallet before sending funds.
        {/if}
      </p>
      <div class="hero-actions">
        <button type="button" class="btn-ink" data-testid="landing-open-react" aria-describedby="testnet-start" on:click={() => onUnlock('react')}>
          {$testnet ? 'Open test wallet' : 'Open wallet'} <span aria-hidden="true">→</span>
        </button>
        <button type="button" class="btn-quiet" data-testid="landing-open-svelte" on:click={() => onUnlock('svelte')}>
          Classic wallet →
        </button>
        <a class="btn-outline" href="/docs?doc=intro">5-Minute Overview</a>
      </div>
    </section>
    <details class="technical">
      <summary>How XLN works · Formulas and technical guides</summary>
      <div class="bound-specimen">
        <div class="specimen-head">
          <span>THE RESERVE–CREDIT BOUND</span>
          <span>−L<sub>L</sub> ≤ Δ ≤ C + L<sub>R</sub></span>
        </div>
        <div class="specimen-axis">
          <div class="axis-seg is-credit">
            <span class="seg-tag">−L<sub>L</sub></span>
            <span class="seg-name">Right lends to Left</span>
          </div>
          <div class="axis-seg is-collateral">
            <span class="seg-tag">0 ≤ Δ ≤ C ($12,000)</span>
            <span class="seg-name">Locked 2-of-2 collateral · exit within response window</span>
          </div>
          <div class="axis-seg is-credit">
            <span class="seg-tag">+L<sub>R</sub> ($2,000)</span>
            <span class="seg-name">Credit you grant the hub · receive without pre-funding</span>
          </div>
        </div>
        <div class="specimen-metrics">
          <div>
            <span class="metric-val">1 RTT / hop</span>
            <span class="metric-lbl">Co-signed bilateral frame updates with zero unrelated-node work</span>
          </div>
          <div>
            <span class="metric-val">$20k net / $500k gross</span>
            <span class="metric-lbl">Intra-batch netting ($480k inflow offsets $500k outflow in one batch)</span>
          </div>
          <div>
            <span class="metric-val">$12,500 paid · $1,500 queued</span>
            <span class="metric-lbl">Example dispute over $14k. Collateral covers $12k and available reserves cover $500. The remaining $1,500 is not guaranteed.</span>
          </div>
        </div>
      </div>

    <section class="primitives-band" aria-label="Core financial primitives">
      <article>
        <span class="cell-num">01 / PAYBOOK</span>
        <h2>Routed payments</h2>
        <p>Onion-encrypted HTLC transfers across hubs in O(hops) bilateral frames unlocked by one preimage.</p>
      </article>
      <article>
        <span class="cell-num">02 / ORDERBOOK</span>
        <h2>Spot &amp; cross-chain swaps</h2>
        <p>Price-time matching inside one Jurisdiction and Ethereum ↔ TRON partial fills via HashLadder.</p>
      </article>
      <article>
        <span class="cell-num">03 / LENDBOOK</span>
        <h2>Credit &amp; term loans</h2>
        <p>Separate saver and borrower Clauses with integer interest accrual frozen at dispute start.</p>
      </article>
      <article>
        <span class="cell-num">04 / COURT EXIT</span>
        <h2>Unilateral exit</h2>
        <p>Exit on-chain with your co-signed state proof. A Watchtower can dispute for you without holding custody.</p>
      </article>
    </section>

    <section class="papers-band" aria-labelledby="canon-heading">
      <div class="papers-intro">
        <p class="mono-kicker">DOCUMENTATION</p>
        <h2 id="canon-heading">Architecture &amp; specifications</h2>
        <p>State-machine model, wide-integer bounds, Clause clamping, and unilateral exit conditions.</p>
      </div>
      <ol class="papers-list">
        <li><a href="/docs?doc=core%2Fuft"><span class="paper-idx">01</span><span class="paper-name">Unified Financial Theory</span><span class="paper-desc">J / E / A decomposition, finality boundaries, and secured vs. unsecured slices</span><span class="paper-arr">→</span></a></li>
        <li><a href="/docs?doc=core%2Fjea-machines"><span class="paper-idx">02</span><span class="paper-name">J / E / A Machines</span><span class="paper-desc">Central banks, RTGS, CSDs, blockchains, hubs, and bilateral accounts</span><span class="paper-arr">→</span></a></li>
        <li><a href="/docs?doc=core%2Finvariant"><span class="paper-idx">03</span><span class="paper-name">RCPAN Invariant</span><span class="paper-desc">Int512 / Int768 domain bounds, unilateral R2C, and the Unilateral Exit Theorem</span><span class="paper-arr">→</span></a></li>
        <li><a href="/docs?doc=core%2Fclauses-and-books"><span class="paper-idx">04</span><span class="paper-name">Clauses &amp; Books</span><span class="paper-desc">WideMath.fill, SwapFill, Entity Books, and resting-order option bounds</span><span class="paper-arr">→</span></a></li>
        <li><a href="/docs?doc=core%2Frjea-architecture"><span class="paper-idx">05</span><span class="paper-name">R → E → A → J Cascade</span><span class="paper-desc">Three-stage Runtime transitions, WAL commit, and external finality</span><span class="paper-arr">→</span></a></li>
        <li><a href="/docs?doc=glossary"><span class="paper-idx">06</span><span class="paper-name">Glossary</span><span class="paper-desc">TradFi ↔ DeFi ↔ UFT term mapping and state-machine vocabulary</span><span class="paper-arr">→</span></a></li>
      </ol>
    </section>
    </details>

    <footer class="minimal-footer">
      <span>xln · AGPL-3.0</span>
      <nav aria-label="Footer navigation">
        <a href="/docs">Documentation</a>
        <a href="/docs?doc=security-bounty">Security Bounty</a>
        <a href="/docs?doc=mainnet">Mainnet Gate</a>
        <a href="https://github.com/xlnfinance/xln" target="_blank" rel="noopener noreferrer">GitHub</a>
      </nav>
    </footer>
  </div>
</div>
