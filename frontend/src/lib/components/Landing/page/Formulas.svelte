<script lang="ts">
  import { PAPERS } from './story.ts';
</script>

<div class="site-questions formulas">
  <details>
    <summary>How xln works, with formulas</summary>
    <div class="bound">
      <h3>The reserve and credit bound: −L<sub>L</sub> ≤ Δ ≤ C + L<sub>R</sub></h3>
      <dl>
        <div><dt>−L<sub>L</sub></dt><dd>Right lends to Left</dd></div>
        <div><dt>0 ≤ Δ ≤ C ($12,000)</dt><dd>Locked 2-of-2 collateral, paid out after the response window</dd></div>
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
        <div><dt>Unilateral exit</dt><dd>Exit on-chain with your co-signed state proof. While you are offline, a Watchtower can answer an old state for you. It cannot start a dispute, and it never holds your money.</dd></div>
      </dl>
      <h3>Architecture and specifications</h3>
      <ul>
        {#each PAPERS as [doc, name, about]}
          <li><a href="/docs?doc={encodeURIComponent(doc)}"><strong>{name}</strong><span>{about}</span></a></li>
        {/each}
      </ul>
    </div>
  </details>
</div>

<style>
  .bound h3 {
    margin: 28px 0 12px;
  }

  .bound dl {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(300px, 100%), 1fr));
    gap: 20px 32px;
    margin: 0;
  }

  .bound dt {
    font-weight: 600;
  }

  .bound dd {
    margin: 4px 0 0;
    color: var(--ink-2);
    font-size: 15px;
  }

  .bound ul {
    padding: 0 0 28px;
    list-style: none;
  }

  .bound li a {
    display: grid;
    grid-template-columns: 240px minmax(0, 1fr);
    gap: 4px 24px;
    padding: 12px;
    margin-inline: -12px;
    border-radius: 10px;
  }

  .bound li a:hover {
    background: var(--press);
  }

  .bound li strong {
    font-weight: 600;
  }

  .bound li span {
    color: var(--ink-2);
  }

  @media (max-width: 640px) {
    .bound li a {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
