<script lang="ts">
  import './landing-page.css';
  import AccountBar from '../account/AccountBar.svelte';
  import ComparisonTable from '../comparison/ComparisonTable.svelte';
  import { FORCED_EXIT_GAS } from '../comparison/comparison.ts';
  import { ECONOMY } from '../account/economy.ts';
  import Entries from '../account/Entries.svelte';
  import Formulas from './Formulas.svelte';
  import SiteFooter from '../SiteFooter.svelte';
  import SiteHeader from '../SiteHeader.svelte';
  import Term from '../account/Term.svelte';
  import type { SiteTheme } from '../theme.ts';
  import WalletShot from './WalletShot.svelte';
  import { DOORS, LOAD, STEPS } from './story.ts';

  const STAGES = [
    { name: 'Today', title: 'A row in their database', text: 'You hold a statement and a legal claim. The record itself belongs to the other side.', bar: { unsigned: 100 }, label: 'An Account that nobody signed', gone: 'You file a claim and wait.' },
    { ...STEPS[0], gone: 'You prove the full amount. What you get depends on what they have left.' },
    { ...STEPS[1], gone: 'The contract pays you the collateralized part, then what the hub has free. The rest is recorded as a debt.' },
    { ...STEPS[2], gone: 'The contract applies the signed terms of the swap, then pays out in the same way.' },
  ];
  let stage = $state(2);
  const now = $derived(STAGES[stage] ?? STAGES[0]!);
  let theme = $state<SiteTheme>('light');
</script>

<div class="site front machine" lang="en">
  <SiteHeader bind:theme />

  <main id="content">
    <section class="open site-wide" aria-labelledby="title">
      <h1 id="title">Co-signed accounts with enforceable exit</h1>
      <div class="intro">
        <p>xln is an open protocol for bilateral off-chain accounts. Both sides sign every balance update, smart-contract collateral settles unilaterally if a hub fails, and credit lines above collateral stay explicit and capped.</p>
        <div class="actions">
          <a class="site-button" href="/install">Join xln</a>
          <a class="site-quiet" href="/docs">Read the protocol</a>
        </div>
      </div>

      <div class="stage site-card">
        <div class="switch" role="group" aria-label="What the Account has">
          {#each STAGES as entry, index}
            <button type="button" aria-pressed={stage === index} onclick={() => { stage = index; }}>{index ? '+ ' : ''}{entry.name}</button>
          {/each}
        </div>
        <div class="parties"><span>You</span><span>Bank, broker, exchange or hub</span></div>
        <AccountBar {...now.bar} label={now.label} />
        <div class="key">{#if stage > 1}<Term of="collateralized" />{/if}{#if stage > 0}<Term of="unsecured" />{:else}<span>Nobody signed it</span>{/if}</div>
        <div class="says">
          <div><h2>{now.title}</h2><p>{now.text}</p></div>
          <div><h3>If the other side disappears</h3><p>{now.gone}</p></div>
        </div>
      </div>
    </section>

    <div class="site-wide wallet"><WalletShot {theme} /></div>

    <section class="block site-wide" aria-labelledby="world-title">
      <h2 id="world-title">The world already runs on accounts</h2>
      <p class="lede">Banks, brokers and exchanges are networks of accounts between two parties. xln keeps that shape and signs it.</p>
      <Entries />
      <ul class="sums">
        {#each ECONOMY as entry}
          <li><b>{entry.kind}</b><strong>${entry.trillions}<small> trillion</small></strong><span>{entry.text}</span><p>{entry.note} <a href={entry.url} target="_blank" rel="noopener noreferrer">{entry.source}</a></p></li>
        {/each}
      </ul>
    </section>

    <section class="block site-wide" aria-labelledby="scale-title">
      <h2 id="scale-title">Scales per hub, not per block</h2>
      <dl class="facts">
        <div><dt>Parallel payment capacity</dt><dd>Payments update only the accounts on the route, with no global block ceiling. Deposits, rebalances, and forced exits ({FORCED_EXIT_GAS}) still settle on-chain.</dd></div>
        <div><dt>{LOAD.rate}</dt><dd>{LOAD.conditions}</dd></div>
        <div><dt>48-hour challenge exit up to collateral</dt><dd>State updates are ordered by nonce. If a hub goes silent or posts an older state, you (or a watchtower) have 48 hours to submit your newer co-signed state on-chain. Your account's locked collateral pays out first, then any unallocated hub reserves in the contract (first-to-settle); any shortfall stays an uncollateralized claim.</dd></div>
      </dl>
      <Formulas />
    </section>

    <section class="block site-wide" id="compare" aria-labelledby="compare-title">
      <h2 id="compare-title">Put it beside anything</h2>
      <p class="lede">The same questions, put to each design. Ethereum, TRON and other chains also work for xln: they are the jurisdictions that hold its collateral.</p>
      <ComparisonTable split />
    </section>

    <section class="block site-wide" aria-labelledby="doors-title">
      <h2 id="doors-title">Start here</h2>
      <nav class="doors" aria-label="Start here">
        {#each DOORS as door}<a href={door.href}><strong>{door.name}</strong><span>{door.text}</span></a>{/each}
      </nav>
    </section>
  </main>

  <SiteFooter />
</div>

<style>
  .open {
    padding-top: clamp(40px, 6vw, 88px);
  }

  h1 {
    max-width: 11ch;
    font-size: clamp(48px, 9.2vw, 128px) !important;
    letter-spacing: -0.055em !important;
    line-height: 0.93 !important;
  }

  .intro {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: end;
    gap: 24px 64px;
    margin-top: 32px;
  }

  .intro p {
    flex: 1 1 420px;
    max-width: 58ch;
    color: var(--ink-2);
    font-size: 19px;
  }

  .stage {
    margin-top: clamp(36px, 5vw, 64px);
    padding: clamp(18px, 3vw, 40px);
  }

  .stage :global(.account-bar) {
    height: clamp(72px, 10vw, 132px);
    border-radius: 12px;
  }

  .stage :global(.account-bar i) {
    transition: flex 0.4s;
  }

  .switch {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .switch button {
    min-height: 44px;
    padding: 0 18px;
    border: 0;
    border-radius: 10px;
    background: var(--well);
    color: var(--ink-2);
    font: inherit;
    font-weight: 550;
    cursor: pointer;
  }

  .switch button[aria-pressed='true'] {
    background: var(--button);
    color: var(--button-ink);
  }

  .parties {
    display: flex;
    justify-content: space-between;
    gap: 20px;
    margin: 32px 0 10px;
    font-weight: 600;
  }

  .key {
    display: flex;
    gap: 20px;
    margin-top: 12px;
    color: var(--ink-2);
    font-size: 14px;
    line-height: 30px;
  }

  .says {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 24px 64px;
    min-height: 130px;
    margin-top: 28px;
  }

  .says h2,
  .says h3 {
    font-size: 22px;
    font-weight: 600;
    letter-spacing: -0.02em;
    line-height: 1.25;
  }

  .says p {
    margin-top: 8px;
    color: var(--ink-2);
    font-size: 17px;
  }

  .sums b {
    display: block;
    margin-bottom: 10px;
    color: var(--ink-3);
    font-weight: 500;
  }

  .sums {
    display: grid;
    margin-top: 64px;
    grid-template-columns: repeat(auto-fit, minmax(min(340px, 100%), 1fr));
    gap: 48px 40px;
    padding: 0;
    list-style: none;
  }

  .sums strong {
    display: block;
    color: var(--display);
    font-size: clamp(48px, 5.4vw, 76px);
    letter-spacing: -0.055em;
    line-height: 1;
  }

  .sums strong small {
    margin-left: 0.25em;
    font-size: 0.34em;
    letter-spacing: -0.02em;
  }

  .sums span {
    display: block;
    margin-top: 12px;
    font-size: 18px;
    font-weight: 550;
  }

  .sums p {
    margin-top: 4px;
    color: var(--ink-3);
    font-size: 14px;
  }

  .facts {
    margin-bottom: 48px;
  }

  @media (max-width: 760px) {
    .switch button {
      flex: 1 1 40%;
    }

    .says {
      grid-template-columns: minmax(0, 1fr);
      min-height: 300px;
      align-content: start;
    }
  }
</style>
